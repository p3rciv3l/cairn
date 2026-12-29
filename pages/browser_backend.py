"""cairn's JSON API for the browser-only build (GitHub Pages).

The real cairn.library runs unchanged inside Pyodide, in a Web Worker. This module stands in for
what a browser can't offer: server.py's routing (FastAPI needs threads), httpx (requests go out
as synchronous XHR from the worker, so only hosts that allow cross-origin reads answer) and
trafilatura (too heavy to ship; links simply have no reader text here).

handle() mirrors server.py route for route: keep the two in step.
"""

from __future__ import annotations

import json
import re
import sys
import threading
import types
from pathlib import Path
from urllib.parse import urlencode, urlparse


# ---- what Pyodide lacks ---------------------------------------------------------

# No threads in the browser: the library only starts them for optional background work
# (1280px image copies, video conversion), so run that work straight away instead.
def _start_inline(self):
    try:
        self.run()
    except Exception:
        pass


threading.Thread.start = _start_inline
threading.Thread.join = lambda self, timeout=None: None


def _install_httpx() -> None:
    from js import XMLHttpRequest  # the worker's own, which may block

    mod = types.ModuleType("httpx")

    class HTTPError(Exception):
        pass

    class RequestError(HTTPError):
        pass

    class ConnectError(RequestError):
        pass

    class Timeout:
        def __init__(self, *args, **kwargs):
            pass

    class URL:
        def __init__(self, url: str):
            self._parsed = urlparse(str(url))
            self.host = self._parsed.hostname or ""

        def __str__(self):
            return self._parsed.geturl()

    class Headers(dict):
        def get(self, key, default=None):
            return super().get(key.lower(), default)

    class Response:
        def __init__(self, status_code: int, url: str, headers: Headers, content: bytes):
            self.status_code = status_code
            self.url = URL(url)
            self.headers = headers
            self.content = content

        @property
        def charset_encoding(self):
            m = re.search(r"charset=([\w-]+)", self.headers.get("content-type", ""), re.I)
            return m.group(1) if m else None

        @property
        def text(self):
            return self.content.decode(self.charset_encoding or "utf-8", errors="replace")

        def json(self):
            return json.loads(self.content)

        def iter_bytes(self, size: int = 65536):
            for i in range(0, len(self.content), size):
                yield self.content[i:i + size]

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

    class Client:
        def __init__(self, *args, headers=None, **kwargs):
            # Browsers set User-Agent and friends themselves and refuse to let pages change them.
            self.headers = {k: v for k, v in (headers or {}).items()
                            if k.lower() in ("accept", "authorization")}

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

        def close(self):
            pass

        def request(self, method: str, url: str, params=None, headers=None):
            if params:
                url += ("&" if "?" in url else "?") + urlencode(params)
            xhr = XMLHttpRequest.new()
            try:
                xhr.open(method, url, False)
                xhr.responseType = "arraybuffer"
                for key, value in {**self.headers, **(headers or {})}.items():
                    xhr.setRequestHeader(key, value)
                xhr.send()
            except Exception as exc:
                raise ConnectError(f"couldn't reach {URL(url).host or url} from the browser") from exc
            if xhr.status == 0:
                raise ConnectError(f"{URL(url).host or url} doesn't allow browser requests")
            found = Headers()
            for line in (xhr.getAllResponseHeaders() or "").split("\r\n"):
                if ":" in line:
                    key, value = line.split(":", 1)
                    found[key.strip().lower()] = value.strip()
            body = xhr.response.to_bytes() if xhr.response is not None else b""
            return Response(xhr.status, xhr.responseURL or url, found, body)

        def get(self, url, params=None, headers=None, **kwargs):
            return self.request("GET", url, params, headers)

        def stream(self, method, url, **kwargs):
            return self.request(method, url, kwargs.get("params"), kwargs.get("headers"))

    for name, value in dict(HTTPError=HTTPError, RequestError=RequestError, ConnectError=ConnectError,
                            TimeoutException=RequestError, Timeout=Timeout, URL=URL, Response=Response,
                            Client=Client).items():
        setattr(mod, name, value)
    sys.modules["httpx"] = mod


def _install_trafilatura() -> None:
    mod = types.ModuleType("trafilatura")
    mod.extract = lambda *args, **kwargs: None
    sys.modules["trafilatura"] = mod


_install_httpx()
_install_trafilatura()

from cairn import discover  # noqa: E402  (needs the httpx above)
from cairn.library import Invalid, Library, NotFound  # noqa: E402

lib: Library | None = None


def open_library(home: str) -> None:
    global lib
    lib = Library(Path(home))


# ---- routing --------------------------------------------------------------------


class Reply:
    """status, a JSON-able body, or raw bytes for a download."""

    def __init__(self, body=None, status: int = 200, data: bytes | None = None,
                 mime: str = "application/json", filename: str = ""):
        self.body, self.status, self.data, self.mime, self.filename = body, status, data, mime, filename


def _int(q: dict, key: str, default: int | None = 0) -> int | None:
    value = q.get(key)
    if value in (None, ""):
        return default
    try:
        return int(value)
    except ValueError:
        raise Invalid(f"{key} must be a number")


def _bool(q: dict, key: str) -> bool:
    return str(q.get(key, "")).lower() in ("1", "true", "yes", "on")


def _opt_int(body: dict, key: str) -> int | None:
    value = body.get(key)
    if value is None:
        return None
    if isinstance(value, bool) or not isinstance(value, (int, float, str)):
        raise Invalid(f"{key} must be a number")
    return int(value)


def _str(body: dict, key: str, default: str | None = "") -> str | None:
    value = body.get(key, default)
    return value if value is None or isinstance(value, str) else str(value)


def route(method: str, path: str, q: dict, body, mime: str, raw: bytes | None) -> Reply:
    m = re.fullmatch
    b = body if isinstance(body, dict) else {}

    # ---- channels
    if path == "/api/channels" and method == "GET":
        return Reply(lib.list_channels(sort=q.get("sort", "updated"), preview=min(max(_int(q, "preview"), 0), 12)))
    if path == "/api/channels" and method == "POST":
        return Reply(lib.create_channel(_str(b, "title"), _str(b, "description")))
    if (g := m(r"/api/channels/([^/]+)", path)):
        slug = g.group(1)
        if method == "GET":
            return Reply(lib.get_channel(slug))
        if method == "PATCH":
            channel = lib.get_channel(slug)
            if b.get("title") is not None or b.get("description") is not None:
                channel = lib.update_channel(slug, _str(b, "title", None), _str(b, "description", None))
            if "folder_id" in b:
                channel = lib.set_channel_folder(channel["slug"], _opt_int(b, "folder_id"))
            if b.get("pinned") is not None:
                channel = lib.pin_channel(channel["slug"], bool(b["pinned"]))
            return Reply(channel)
        if method == "DELETE":
            return Reply(lib.delete_channel(slug, delete_orphans=q.get("orphans", "keep") == "delete"))
    if (g := m(r"/api/channels/([^/]+)/contents", path)) and method == "GET":
        return Reply(lib.channel_contents(g.group(1), _int(q, "offset"), _int(q, "limit", 60),
                                          q.get("sort", "desc"), q.get("order", ""), _int(q, "seed", 1)))
    if (g := m(r"/api/channels/([^/]+)/pin", path)) and method == "POST":
        block_id, child = _opt_int(b, "block_id"), _str(b, "child", None)
        if (block_id is None) == (child is None):
            raise Invalid("pin a block or a channel")
        done = lib.pin(g.group(1), [block_id] if block_id is not None else [], [child] if child else [],
                       bool(b.get("pinned", True)))
        if not done:
            raise NotFound("that isn't in this channel")
        return Reply({"ok": True})
    if (g := m(r"/api/channels/([^/]+)/reorder", path)) and method == "POST":
        lib.reorder(g.group(1), _opt_int(b, "connection_id"), _opt_int(b, "before"), _opt_int(b, "after"))
        return Reply({"ok": True})
    if (g := m(r"/api/channels/([^/]+)/export", path)) and method == "GET":
        slug = g.group(1)
        lib.get_channel(slug)
        out = lib.store.new_tmp(".zip")
        try:
            lib.export_channel(slug, out)
            return Reply(data=out.read_bytes(), mime="application/zip", filename=f"{slug}.zip")
        finally:
            out.unlink(missing_ok=True)

    # ---- folders
    if path == "/api/folders" and method == "GET":
        return Reply(lib.list_folders())
    if path == "/api/folders" and method == "POST":
        return Reply(lib.create_folder(_str(b, "name")))
    if (g := m(r"/api/folders/(\d+)", path)):
        if method == "PATCH":
            return Reply(lib.update_folder(int(g.group(1)), _str(b, "name", None), _opt_int(b, "position")))
        if method == "DELETE":
            lib.delete_folder(int(g.group(1)))
            return Reply({"ok": True})

    # ---- blocks
    if path == "/api/blocks" and method == "GET":
        return Reply(lib.list_blocks(_int(q, "offset"), _int(q, "limit", 60), q.get("kind", ""),
                                     _bool(q, "unconnected"), q.get("order", "newest"), _int(q, "seed", 1)))
    if path == "/api/feed" and method == "GET":
        return Reply(lib.feed(_int(q, "offset"), _int(q, "limit", 12)))
    if path == "/api/random" and method == "GET":
        return Reply(lib.random_block())
    if path == "/api/bulk" and method == "POST":
        ids = b.get("block_ids")
        if not isinstance(ids, list):
            raise Invalid("block_ids must be a list")
        return Reply(lib.bulk(_str(b, "action"), ids, _str(b, "channel")))
    if path == "/api/blocks" and method == "POST":
        if b.get("url"):
            return Reply(lib.add_url(_str(b, "url"), title=_str(b, "title"), description=_str(b, "description"),
                                     image=_str(b, "image"), channel=_str(b, "channel", None),
                                     fetch_page=bool(b.get("fetch", True))))
        if b.get("text"):
            return Reply(lib.add_text(_str(b, "text"), title=_str(b, "title"), description=_str(b, "description"),
                                      source_url=_str(b, "source_url"), channel=_str(b, "channel", None)))
        raise Invalid("nothing to add")
    if path == "/api/upload" and method == "POST":
        channel = q.get("channel") or None
        if channel:
            lib.get_channel(channel)
        tmp = lib.store.new_tmp()
        tmp.write_bytes(raw or b"")
        try:
            return Reply(lib.add_file(tmp, q.get("filename", "file"), mime, channel=channel))
        finally:
            tmp.unlink(missing_ok=True)
    if (g := m(r"/api/blocks/(\d+)", path)):
        block_id = int(g.group(1))
        if method == "GET":
            return Reply(lib.get_block(block_id))
        if method == "PATCH":
            return Reply(lib.update_block(block_id, _str(b, "title", None), _str(b, "description", None),
                                          _str(b, "content", None)))
        if method == "DELETE":
            lib.delete_block(block_id)
            return Reply({"ok": True})
    if (g := m(r"/api/blocks/(\d+)/reader", path)) and method == "POST":
        return Reply(lib.fetch_reader(int(g.group(1))))
    if (g := m(r"/api/blocks/(\d+)/media", path)) and method == "POST":
        return Reply(lib.media_details(int(g.group(1))))

    # ---- connections, search, stats
    if path == "/api/connections" and method == "POST":
        return Reply(lib.connect(_str(b, "channel"), _opt_int(b, "block_id"), _str(b, "child", None)))
    if path == "/api/connections" and method == "DELETE":
        lib.disconnect(q.get("channel", ""), _int(q, "block_id", None), q.get("child") or None)
        return Reply({"ok": True})
    if path == "/api/search" and method == "GET":
        return Reply(lib.search(q.get("q", ""), _int(q, "offset"), _int(q, "limit", 60), q.get("kind", ""),
                                q.get("channel", ""), q.get("sort", "relevance")))
    if path == "/api/discover" and method == "GET":
        try:
            return Reply(discover.search(q.get("q", ""), _int(q, "page", 1)))
        except discover.Unavailable as exc:
            return Reply({"detail": str(exc)}, 502)
    if path == "/api/stats" and method == "GET":
        return Reply(lib.stats())
    return Reply({"detail": "not found"}, 404)


MUTATES = ("POST", "PATCH", "PUT", "DELETE")


def handle(method: str, path: str, query_json: str, mime: str, raw) -> dict:
    """Entry point from the worker. raw: the request body as bytes (JSON or an upload)."""
    method = method.upper()
    q = json.loads(query_json or "{}")
    if raw is not None and type(raw).__name__ == "JsNull":  # JS null arrives as JsNull, not None
        raw = None
    if raw is not None:
        raw = raw.to_bytes() if hasattr(raw, "to_bytes") else bytes(raw)  # a JS Uint8Array, or bytes
    body = None
    mime = (mime or "").split(";")[0].strip().lower()
    if raw is not None and mime == "application/json":
        try:
            body = json.loads(raw.decode("utf-8") or "null")
        except ValueError:
            return {"status": 400, "json": json.dumps({"detail": "that request isn't valid JSON"})}
    try:
        reply = route(method, path, q, body, mime, raw)
    except NotFound as exc:
        reply = Reply({"detail": str(exc)}, 404)
    except Invalid as exc:
        reply = Reply({"detail": str(exc)}, 400)
    except (TypeError, ValueError) as exc:
        reply = Reply({"detail": f"bad request: {exc}"}, 400)
    if reply.data is not None:
        from pyodide.ffi import to_js

        return {"status": reply.status, "data": to_js(reply.data), "mime": reply.mime, "filename": reply.filename}
    return {"status": reply.status, "json": json.dumps(reply.body, ensure_ascii=False)}
