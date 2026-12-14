"""HTTP layer: a JSON API over the library, stored files, and the single-page frontend."""

from __future__ import annotations

import mimetypes
import tempfile
from pathlib import Path
from urllib.parse import urlparse

from fastapi import FastAPI, Request
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import FileResponse, JSONResponse, PlainTextResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel
from starlette.background import BackgroundTask

from . import discover
from .library import Invalid, Library, NotFound

STATIC = Path(__file__).parent / "static"

PAGE_CSP = (
    "default-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; "
    "style-src 'self' 'unsafe-inline'; script-src 'self'; object-src 'none'; base-uri 'none'; "
    # frames: any https page, for the link "Preview website" (I) view. Those frames are always
    # sandboxed to scripts only (no same-origin, forms or popups), so they cannot reach cairn.
    "form-action 'self'; frame-ancestors 'none'; frame-src 'self' https:"
)
# stored files that could carry script (svg, html, ...) are never allowed to run it
INERT_CSP = "sandbox; default-src 'none'; style-src 'unsafe-inline'"
RASTER_OR_AV = ("image/jpeg", "image/png", "image/gif", "image/webp", "image/avif", "video/", "audio/")


class ChannelIn(BaseModel):
    title: str
    description: str = ""


class ChannelPatch(BaseModel):
    title: str | None = None
    description: str | None = None
    pinned: bool | None = None
    folder_id: int | None = None  # send null to take the channel out of its folder


class FolderIn(BaseModel):
    name: str


class FolderPatch(BaseModel):
    name: str | None = None
    position: int | None = None


class PinIn(BaseModel):
    block_id: int | None = None
    child: str | None = None
    pinned: bool = True


class BulkIn(BaseModel):
    action: str
    block_ids: list[int]
    channel: str = ""


class BlockIn(BaseModel):
    channel: str | None = None
    text: str | None = None
    url: str | None = None
    title: str = ""
    description: str = ""
    image: str = ""
    source_url: str = ""
    fetch: bool = True  # False: save the url as given, without requesting the page


class BlockPatch(BaseModel):
    title: str | None = None
    description: str | None = None
    content: str | None = None


class ConnectionIn(BaseModel):
    channel: str
    block_id: int | None = None
    child: str | None = None


class ReorderIn(BaseModel):
    connection_id: int
    before: int | None = None
    after: int | None = None


def create_app(lib: Library, allowed_hosts: set[str] | None = None) -> FastAPI:
    """allowed_hosts: exact Host header values to serve (None disables the check, for tests)."""
    app = FastAPI(title="cairn", docs_url=None, redoc_url=None, openapi_url=None)

    @app.middleware("http")
    async def guard(request: Request, call_next):
        # This server has no login, so it must only ever answer its own pages:
        # the Host check stops DNS rebinding, the Origin checks stop other sites
        # (or other local dev servers) from driving the API through the browser.
        host = request.headers.get("host", "")
        if allowed_hosts is not None and host not in allowed_hosts:
            return PlainTextResponse("forbidden host", status_code=403)
        path = request.url.path
        if path.startswith("/api/"):
            origin = request.headers.get("origin")
            if origin and urlparse(origin).netloc != host:
                return PlainTextResponse("cross-origin request refused", status_code=403)
            if request.headers.get("sec-fetch-site", "same-origin") not in ("same-origin", "none"):
                return PlainTextResponse("cross-site request refused", status_code=403)
        response = await call_next(request)
        if not path.startswith(("/api/", "/files/")):
            response.headers["Cache-Control"] = "no-cache"
        return response

    @app.exception_handler(NotFound)
    async def not_found(_: Request, exc: NotFound):
        return JSONResponse({"detail": str(exc)}, status_code=404)

    @app.exception_handler(Invalid)
    async def invalid(_: Request, exc: Invalid):
        return JSONResponse({"detail": str(exc)}, status_code=400)

    # ---- channels -------------------------------------------------------

    @app.get("/api/channels")
    def list_channels(sort: str = "updated", preview: int = 0):
        return lib.list_channels(sort=sort, preview=min(max(preview, 0), 12))

    @app.post("/api/channels")
    def create_channel(body: ChannelIn):
        return lib.create_channel(body.title, body.description)

    @app.get("/api/channels/{slug}")
    def get_channel(slug: str):
        return lib.get_channel(slug)

    @app.patch("/api/channels/{slug}")
    def update_channel(slug: str, body: ChannelPatch):
        channel = lib.get_channel(slug)
        if body.title is not None or body.description is not None:
            channel = lib.update_channel(slug, body.title, body.description)
        if "folder_id" in body.model_fields_set:
            channel = lib.set_channel_folder(channel["slug"], body.folder_id)
        if body.pinned is not None:
            channel = lib.pin_channel(channel["slug"], body.pinned)
        return channel

    @app.delete("/api/channels/{slug}")
    def delete_channel(slug: str, orphans: str = "keep"):
        return lib.delete_channel(slug, delete_orphans=orphans == "delete")

    @app.get("/api/channels/{slug}/contents")
    def channel_contents(slug: str, offset: int = 0, limit: int = 60, sort: str = "desc", order: str = "", seed: int = 1):
        return lib.channel_contents(slug, offset, limit, sort, order, seed)

    @app.post("/api/channels/{slug}/pin")
    def pin(slug: str, body: PinIn):
        if (body.block_id is None) == (body.child is None):
            raise Invalid("pin a block or a channel")
        done = lib.pin(slug, [body.block_id] if body.block_id is not None else [],
                       [body.child] if body.child else [], body.pinned)
        if not done:
            raise NotFound("that isn't in this channel")
        return {"ok": True}

    @app.get("/api/folders")
    def list_folders():
        return lib.list_folders()

    @app.post("/api/folders")
    def create_folder(body: FolderIn):
        return lib.create_folder(body.name)

    @app.patch("/api/folders/{folder_id}")
    def update_folder(folder_id: int, body: FolderPatch):
        return lib.update_folder(folder_id, body.name, body.position)

    @app.delete("/api/folders/{folder_id}")
    def delete_folder(folder_id: int):
        lib.delete_folder(folder_id)
        return {"ok": True}

    @app.post("/api/channels/{slug}/reorder")
    def reorder(slug: str, body: ReorderIn):
        lib.reorder(slug, body.connection_id, body.before, body.after)
        return {"ok": True}

    @app.get("/api/channels/{slug}/export")
    def export_channel(slug: str):
        lib.get_channel(slug)
        handle = tempfile.NamedTemporaryFile(suffix=".zip", delete=False)
        handle.close()
        out = Path(handle.name)
        try:
            lib.export_channel(slug, out)
        except BaseException:
            out.unlink(missing_ok=True)
            raise
        return FileResponse(out, media_type="application/zip", filename=f"{slug}.zip",
                            background=BackgroundTask(out.unlink, missing_ok=True))

    # ---- blocks ---------------------------------------------------------

    @app.get("/api/blocks")
    def list_blocks(offset: int = 0, limit: int = 60, kind: str = "", unconnected: bool = False,
                    order: str = "newest", seed: int = 1):
        return lib.list_blocks(offset, limit, kind, unconnected, order, seed)

    @app.get("/api/feed")
    def feed(offset: int = 0, limit: int = 12):
        return lib.feed(offset, limit)

    @app.get("/api/random")
    def random_block():
        return lib.random_block()

    @app.post("/api/bulk")
    def bulk(body: BulkIn):
        return lib.bulk(body.action, body.block_ids, body.channel)

    @app.post("/api/blocks")
    def create_block(body: BlockIn):
        if body.url:
            return lib.add_url(body.url, title=body.title, description=body.description,
                               image=body.image, channel=body.channel, fetch_page=body.fetch)
        if body.text:
            return lib.add_text(body.text, title=body.title, description=body.description,
                                source_url=body.source_url, channel=body.channel)
        raise Invalid("nothing to add")

    @app.post("/api/upload")
    async def upload(request: Request, filename: str = "file", channel: str | None = None):
        if channel:
            await run_in_threadpool(lib.get_channel, channel)
        tmp = lib.store.new_tmp()
        try:
            with open(tmp, "wb") as f:
                async for chunk in request.stream():
                    f.write(chunk)
            return await run_in_threadpool(
                lib.add_file, tmp, filename, request.headers.get("content-type", ""), channel=channel
            )
        finally:
            tmp.unlink(missing_ok=True)

    @app.get("/api/blocks/{block_id}")
    def get_block(block_id: int):
        return lib.get_block(block_id)

    @app.post("/api/blocks/{block_id}/reader")
    def fetch_reader(block_id: int):
        return lib.fetch_reader(block_id)

    @app.post("/api/blocks/{block_id}/media")
    def media_details(block_id: int):
        return lib.media_details(block_id)

    @app.patch("/api/blocks/{block_id}")
    def update_block(block_id: int, body: BlockPatch):
        return lib.update_block(block_id, body.title, body.description, body.content)

    @app.delete("/api/blocks/{block_id}")
    def delete_block(block_id: int):
        lib.delete_block(block_id)
        return {"ok": True}

    # ---- connections, search, stats -------------------------------------

    @app.post("/api/connections")
    def connect(body: ConnectionIn):
        return lib.connect(body.channel, body.block_id, body.child)

    @app.delete("/api/connections")
    def disconnect(channel: str, block_id: int | None = None, child: str | None = None):
        lib.disconnect(channel, block_id, child)
        return {"ok": True}

    @app.get("/api/search")
    def search(q: str = "", offset: int = 0, limit: int = 60, kind: str = "", channel: str = "",
               sort: str = "relevance"):
        return lib.search(q, offset, limit, kind, channel, sort)

    @app.get("/api/discover")
    def discover_search(q: str = "", page: int = 1):
        try:
            return discover.search(q, page)
        except discover.Unavailable as exc:
            return JSONResponse({"detail": str(exc)}, status_code=502)

    @app.get("/api/stats")
    def stats():
        return lib.stats()

    @app.api_route("/api/{rest:path}", methods=["GET", "POST", "PUT", "PATCH", "DELETE"])
    def api_fallback(rest: str):
        return JSONResponse({"detail": "not found"}, status_code=404)

    # ---- files and frontend ---------------------------------------------

    @app.get("/files/{rel:path}")
    def files(rel: str):
        try:
            path = lib.store.path(rel)
        except ValueError:
            return PlainTextResponse("not found", status_code=404)
        if rel.startswith("m/") and not path.is_file():
            stem = Path(rel).stem
            if not (stem.isalnum() and lib.medium_file(stem) == rel):
                return PlainTextResponse("not found", status_code=404)
        if rel.startswith("tmp/") or not path.is_file():
            return PlainTextResponse("not found", status_code=404)
        mime = mimetypes.guess_type(path.name)[0] or "application/octet-stream"
        headers = {"Cache-Control": "private, max-age=31536000, immutable", "X-Content-Type-Options": "nosniff"}
        if mime.startswith(RASTER_OR_AV) or mime == "application/pdf":
            return FileResponse(path, media_type=mime, headers=headers)
        headers["Content-Security-Policy"] = INERT_CSP
        if mime in ("image/svg+xml", "text/plain"):
            return FileResponse(path, media_type=mime, headers=headers)
        return FileResponse(path, media_type=mime, headers=headers, filename=path.name)

    app.mount("/static", StaticFiles(directory=STATIC), name="static")

    @app.get("/{path:path}")
    def frontend(path: str):
        return FileResponse(STATIC / "index.html", media_type="text/html",
                            headers={"Content-Security-Policy": PAGE_CSP, "Referrer-Policy": "no-referrer"})

    return app
