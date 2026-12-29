"""Search beyond the library: Are.na's public search, shown as a list of results.

Like an embedded web search: cairn shows what Are.na finds and links back to it.
Nothing from Are.na is stored, and no images are fetched, hotlinked or passed on:
results carry titles, text, links and credits only. Saving a result into cairn
saves the original source (fetched from its own site), or a plain link to Are.na.
"""

from __future__ import annotations

import re

import httpx

API = "https://api.are.na/v2"
SITE = "https://www.are.na"
PER = 24
KINDS = {"Image": "image", "Text": "text", "Link": "link", "Media": "media", "Attachment": "attachment"}


def is_arena_host(host: str) -> bool:
    host = (host or "").lower()
    return host == "are.na" or host.endswith(".are.na") or host.startswith("arena-") or ".arena-" in host


class Unavailable(Exception):
    pass


def _client() -> httpx.Client:
    return httpx.Client(timeout=20, follow_redirects=True,
                        headers={"User-Agent": "cairn (local library)", "Accept": "application/json"})


def _text(value, limit: int = 420) -> str:
    text = re.sub(r"\s+", " ", value or "").strip()
    return text if len(text) <= limit else text[: limit - 1].rstrip() + "…"


def _person(user) -> str:
    return (user or {}).get("full_name") or (user or {}).get("username") or ""


def _block(raw: dict) -> dict:
    source = raw.get("source") or {}
    url = source.get("url") or ""
    host = re.sub(r"^www\.", "", httpx.URL(url).host) if re.match(r"^https?://", url, re.I) else ""
    if not host or is_arena_host(host):
        url, host = "", ""  # an upload to Are.na itself has no outside source to save
    kind = KINDS.get(raw.get("class") or "", "link")
    return {
        "type": "block",
        "id": raw.get("id"),
        "kind": kind,
        "title": _text(raw.get("title") or raw.get("generated_title") or "", 200),
        "text": _text(raw.get("content") if kind == "text" else raw.get("description")),
        "source_url": url,
        "host": host,
        "by": _person(raw.get("user")),
        "created_at": raw.get("created_at") or "",
        "arena_url": f"{SITE}/block/{raw.get('id')}",
    }


def _channel(raw: dict) -> dict:
    owner = raw.get("owner_slug") or (raw.get("user") or {}).get("slug") or ""
    return {
        "type": "channel",
        "id": raw.get("id"),
        "title": _text(raw.get("title") or "", 200),
        "length": raw.get("length") or 0,
        "by": _person(raw.get("user")),
        "updated_at": raw.get("updated_at") or "",
        "arena_url": f"{SITE}/{owner}/{raw.get('slug')}" if owner and raw.get("slug") else SITE,
    }


def search(query: str, page: int = 1, http: httpx.Client | None = None) -> dict:
    query = " ".join((query or "").split())[:200]
    if not query:
        return {"query": "", "page": 1, "pages": 0, "blocks": [], "channels": []}
    page = min(max(int(page), 1), 100)
    own = http is None
    http = http or _client()
    try:
        r = http.get(f"{API}/search", params={"q": query, "page": page, "per": PER})
        if r.status_code != 200:
            raise Unavailable(f"Are.na search answered {r.status_code}")
        data = r.json()
        return {
            "query": query,
            "page": page,
            "pages": int(data.get("total_pages") or 0),
            "blocks": [_block(b) for b in data.get("blocks") or [] if b.get("id")],
            "channels": [_channel(c) for c in data.get("channels") or [] if c.get("id")] if page == 1 else [],
        }
    except httpx.HTTPError as exc:
        raise Unavailable(f"couldn't reach Are.na ({exc.__class__.__name__})") from exc
    except ValueError as exc:
        raise Unavailable("Are.na sent something unreadable") from exc
    finally:
        if own:
            http.close()
