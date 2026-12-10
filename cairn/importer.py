"""Copy your own channels out of Are.na into the local library, through its public API (v3).

Safe to re-run: blocks and channels already imported are recognised, so a second run only
adds what is new, and a block that sits in several channels there is one shared block here.
"""

from __future__ import annotations

import time
from collections import Counter
from pathlib import Path
from urllib.parse import urlparse

import httpx

from . import web
from .config import data_home
from .library import Library

API = "https://api.are.na/v3"
SOURCE = "arena"
MAX_DEPTH = 4


class ImportFailed(Exception):
    pass


class Api:
    """The JSON API. The token, if any, is only ever sent here, never to file hosts."""

    def __init__(self, token: str = "", out=print):
        headers = {"User-Agent": "cairn-importer", "Accept": "application/json"}
        if token:
            headers["Authorization"] = f"Bearer {token}"
        self.http = httpx.Client(base_url=API, headers=headers, timeout=40, follow_redirects=True)
        self.out = out

    def _pace(self, response: httpx.Response) -> None:
        """The API allows a fixed number of requests a minute: wait when the allowance is spent."""
        try:
            remaining = int(response.headers.get("x-ratelimit-remaining", "99"))
            reset = float(response.headers.get("x-ratelimit-reset", "0"))
        except ValueError:
            return
        if remaining <= 1 and reset:
            wait = min(max(reset - time.time(), 0) + 1, 75)
            self.out(f"  (pausing {wait:.0f}s for the API's rate limit)")
            time.sleep(wait)

    def get(self, path: str, **params) -> dict:
        for attempt in range(6):
            try:
                r = self.http.get(path, params=params)
            except httpx.HTTPError as exc:
                if attempt == 5:
                    raise ImportFailed(f"network error: {exc}") from exc
                time.sleep(2 + attempt * 3)
                continue
            if r.status_code == 429 or r.status_code >= 500:
                try:
                    wait = float(r.headers.get("retry-after", ""))
                except ValueError:
                    wait = 10 + attempt * 10
                self.out(f"  (API said {r.status_code}; retrying in {wait:.0f}s)")
                time.sleep(min(wait, 90))
                continue
            if r.status_code in (401, 403):
                raise ImportFailed("not allowed to read that. If it is private, pass --token (or set ARENA_TOKEN).")
            if r.status_code == 404:
                raise ImportFailed(f"not found: {path} (private channels also look like this without --token)")
            if r.status_code >= 400:
                raise ImportFailed(f"API error {r.status_code} for {path}")
            self._pace(r)
            return r.json()
        raise ImportFailed(f"gave up on {path} after repeated errors")

    def pages(self, path: str, **params):
        page = 1
        while True:
            body = self.get(path, page=page, **params)
            yield from body.get("data", [])
            if not (body.get("meta") or {}).get("has_more_pages"):
                return
            page += 1


def download(http: httpx.Client, url: str, lib: Library) -> Path:
    """Fetch a stored file (image original, attachment) to a temp file."""
    tmp = lib.store.new_tmp()
    try:
        with http.stream("GET", url) as r:
            if r.status_code >= 400:
                raise ImportFailed(f"file download failed (HTTP {r.status_code})")
            with open(tmp, "wb") as f:
                for chunk in r.iter_bytes(65536):
                    f.write(chunk)
    except BaseException:
        tmp.unlink(missing_ok=True)
        raise
    return tmp


def slug_of(reference: str) -> str:
    """'https://www.are.na/someone/my-channel' or 'my-channel' -> 'my-channel'."""
    reference = reference.strip()
    if "://" in reference or reference.startswith("www.") or "are.na/" in reference:
        path = urlparse(reference if "://" in reference else f"https://{reference}").path
        reference = [part for part in path.split("/") if part][-1] if path.strip("/") else ""
    return reference


def _markdown(field) -> str:
    return (field or {}).get("markdown") or "" if isinstance(field, dict) else (field or "")


class Importer:
    def __init__(self, lib: Library, api: Api, files: httpx.Client, *, nested: bool = False,
                 limit: int = 0, out=print):
        self.lib, self.api, self.files = lib, api, files
        self.nested, self.limit, self.out = nested, limit, out
        self.done: dict[str, str] = {}  # remote channel id -> local slug, for this run
        self.totals: Counter = Counter()
        self.skipped_channels: list[str] = []

    def channel(self, slug: str, into: str = "", depth: int = 0) -> str:
        remote = self.api.get(f"/channels/{slug}")
        remote_id = str(remote["id"])
        if remote_id in self.done:
            return self.done[remote_id]
        local = self.lib.imported_channel(SOURCE, remote_id)
        if local is None:
            made = self.lib.create_channel(into or remote.get("title") or slug, _markdown(remote.get("description")),
                                           created_at=remote.get("created_at"))
            self.lib.remember_import(SOURCE, "channel", remote_id, made["id"])
            local = made["slug"]
            self.out(f"{'  ' * depth}{remote.get('title')}  ->  new channel '{made['title']}'")
        else:
            self.out(f"{'  ' * depth}{remote.get('title')}  ->  updating '{local}'")
        self.done[remote_id] = local

        seen = 0
        for item in self.api.pages(f"/channels/{slug}/contents", per=100, sort="position_asc"):
            if self.limit and seen >= self.limit:
                break
            seen += 1
            label = (item.get("title") or item.get("type") or "item")[:60]
            try:
                outcome = self.item(item, local, depth)
            except Exception as exc:  # one bad block shouldn't end the whole import
                outcome = "failed"
                self.out(f"{'  ' * depth}  ! {label}: {exc}")
            self.totals[outcome] += 1
            if outcome not in ("already here", "failed", "nested channel skipped"):
                self.out(f"{'  ' * depth}  + {outcome}: {label}")
        return local

    def item(self, item: dict, local: str, depth: int) -> str:
        kind = item.get("type")
        if kind == "Channel":
            if not self.nested or depth >= MAX_DEPTH:
                self.skipped_channels.append(item.get("slug", ""))
                return "nested channel skipped"
            child = self.channel(item["slug"], depth=depth + 1)
            self.lib.connect(local, child=child)
            return "channel"

        remote_id = str(item["id"])
        existing = self.lib.imported_block(SOURCE, remote_id)
        if existing is not None:
            self.lib.connect(local, block_id=existing)
            return "already here"

        common = {
            "title": item.get("title") or "",
            "description": _markdown(item.get("description")),
            "channel": local,
            "created_at": item.get("created_at"),
        }
        source = (item.get("source") or {}).get("url") or ""
        image = item.get("image") or {}

        if kind == "Text":
            block = self.lib.add_text(_markdown(item.get("content")), source_url=source, **common)
        elif kind == "Attachment":
            attachment = item.get("attachment") or {}
            tmp = download(self.files, attachment["url"], self.lib)
            try:
                block = self.lib.add_file(tmp, attachment.get("filename") or "", attachment.get("content_type") or "",
                                          source_url=source, **common)
            finally:
                tmp.unlink(missing_ok=True)
        elif kind in ("Link", "Embed") and source:
            block = self.lib.add_url(source, image=image.get("src") or "", fetch_page=False, **common)
        elif image.get("src"):  # images, and links/embeds that lost their url
            tmp = download(self.files, image["src"], self.lib)
            try:
                # the stored name there is a meaningless hash, so only the type is kept
                block = self.lib.add_file(tmp, "", image.get("content_type") or "", source_url=source, **common)
            finally:
                tmp.unlink(missing_ok=True)
            kind = "Image"
        else:
            return "failed"
        self.lib.remember_import(SOURCE, "block", remote_id, block["id"])
        return kind.lower()


def run(args) -> int:
    def out(line: str) -> None:
        print(line, flush=True)

    if not args.channels and not args.user:
        out("Name a channel (slug or url), or use --user to import everything a profile owns.")
        return 2
    lib = Library(data_home())
    api = Api(args.token, out)
    importer = None
    try:
        with web.client() as files:
            importer = Importer(lib, api, files, nested=args.nested, limit=args.limit, out=out)
            targets = [slug_of(c) for c in args.channels]
            if args.user:
                user = slug_of(args.user)
                out(f"Listing channels owned by {user}…")
                for channel in api.pages(f"/users/{user}/contents", type="Channel", per=100):
                    if (channel.get("owner") or {}).get("slug") == user and channel.get("slug"):
                        targets.append(channel["slug"])
            for slug in dict.fromkeys(t for t in targets if t):
                importer.channel(slug, into=args.into if len(targets) == 1 else "")
    except ImportFailed as exc:
        out(f"Stopped: {exc}")
        return 1
    except KeyboardInterrupt:
        out("Interrupted. Run the same command again to pick up where it stopped.")
        return 130
    finally:
        if importer and importer.totals:
            summary = ", ".join(f"{count} {name}" for name, count in sorted(importer.totals.items()))
            out(f"Done: {summary}.")
            nested = sorted(set(filter(None, importer.skipped_channels)))
            if nested:
                out(f"Channels connected inside were not followed ({', '.join(nested[:12])}"
                    f"{'…' if len(nested) > 12 else ''}). Add --nested to bring them along.")
    return 0

