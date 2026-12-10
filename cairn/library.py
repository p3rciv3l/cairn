"""The library: channels, blocks and the connections between them.

Everything the HTTP layer and the command line do goes through this class.
"""

from __future__ import annotations

import json
import mimetypes
import re
import sqlite3
import zipfile
from pathlib import Path

from markdown_it import MarkdownIt

from . import web
from .db import Database, now, unique_slug
from .store import Store, clean_ext

HUES = 6
BLOCK_KINDS = ("image", "text", "link", "media", "attachment")


class NotFound(Exception):
    pass


class Invalid(Exception):
    pass


def _clean_filename(name: str) -> str:
    name = re.sub(r"[\x00-\x1f/\\]+", " ", name or "").strip().strip(".")
    return name[:200]


class Library:
    def __init__(self, home: Path):
        self.home = Path(home)
        self.home.mkdir(parents=True, exist_ok=True)
        self.db = Database(self.home / "cairn.db")
        self.store = Store(self.home / "files")
        # raw HTML stays escaped and unsafe link schemes are refused by markdown-it
        self._md = MarkdownIt("commonmark", {"html": False, "linkify": True, "breaks": True}).enable(
            ["linkify", "strikethrough", "table"]
        )

    def render(self, text: str) -> str:
        return self._md.render(text or "")

    # ---- serialisation --------------------------------------------------

    def _block(self, row: sqlite3.Row) -> dict:
        d = dict(row)
        d["type"] = "block"
        try:
            d["meta"] = json.loads(d["meta"] or "{}")
        except ValueError:
            d["meta"] = {}
        for key in ("file", "thumb", "display"):
            d[key + "_url"] = f"/files/{d[key]}" if d[key] else ""
        if d["kind"] == "text":
            d["html"] = self.render(d["content"])
        d["description_html"] = self.render(d["description"]) if d["description"] else ""
        d["host"] = web.host_of(d["source_url"])
        return d

    def _channel(self, row: sqlite3.Row) -> dict:
        d = dict(row)
        d["type"] = "channel"
        d["hue"] = d["id"] % HUES
        d["description_html"] = self.render(d["description"]) if d["description"] else ""
        return d

    _CHANNEL_SQL = (
        "SELECT ch.*, (SELECT COUNT(*) FROM connections x WHERE x.channel_id = ch.id) AS count "
        "FROM channels ch "
    )

    def _channel_row(self, conn: sqlite3.Connection, slug: str) -> sqlite3.Row:
        row = conn.execute(self._CHANNEL_SQL + "WHERE ch.slug = ?", (slug,)).fetchone()
        if row is None:
            raise NotFound(f"no channel '{slug}'")
        return row

    # ---- search index ---------------------------------------------------

    def _index_block(self, conn: sqlite3.Connection, block_id: int) -> None:
        conn.execute("DELETE FROM search WHERE rowid = ?", (block_id * 2,))
        r = conn.execute("SELECT * FROM blocks WHERE id = ?", (block_id,)).fetchone()
        if r is None:
            return
        try:
            meta = json.loads(r["meta"] or "{}")
        except ValueError:
            meta = {}
        parts = [r["description"], r["content"], r["source_url"], r["filename"],
                 meta.get("site", ""), meta.get("author", ""), meta.get("excerpt", "")]
        conn.execute(
            "INSERT INTO search(rowid, title, body) VALUES (?, ?, ?)",
            (block_id * 2, r["title"], "\n".join(p for p in parts if p)),
        )

    def _index_channel(self, conn: sqlite3.Connection, channel_id: int) -> None:
        conn.execute("DELETE FROM search WHERE rowid = ?", (channel_id * 2 + 1,))
        r = conn.execute("SELECT title, description FROM channels WHERE id = ?", (channel_id,)).fetchone()
        if r is not None:
            conn.execute(
                "INSERT INTO search(rowid, title, body) VALUES (?, ?, ?)",
                (channel_id * 2 + 1, r["title"], r["description"]),
            )

    # ---- channels -------------------------------------------------------

    def create_channel(self, title: str, description: str = "", created_at: str | None = None) -> dict:
        title = " ".join((title or "").split())
        if not title:
            raise Invalid("a channel needs a title")
        stamp = created_at or now()
        with self.db.connect() as conn:
            slug = unique_slug(conn, title)
            cur = conn.execute(
                "INSERT INTO channels(slug, title, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
                (slug, title[:200], description.strip(), stamp, stamp),
            )
            self._index_channel(conn, cur.lastrowid)
            return self._channel(self._channel_row(conn, slug))

    def get_channel(self, slug: str) -> dict:
        with self.db.connect() as conn:
            row = self._channel_row(conn, slug)
            channel = self._channel(row)
            parents = conn.execute(
                self._CHANNEL_SQL
                + "JOIN connections c ON c.channel_id = ch.id WHERE c.child_id = ? ORDER BY ch.title COLLATE NOCASE",
                (row["id"],),
            ).fetchall()
            channel["parents"] = [self._channel(p) for p in parents]
            return channel

    def update_channel(self, slug: str, title: str | None = None, description: str | None = None) -> dict:
        with self.db.connect() as conn:
            row = self._channel_row(conn, slug)
            new_slug = slug
            if title is not None:
                title = " ".join(title.split())
                if not title:
                    raise Invalid("a channel needs a title")
                if title != row["title"]:
                    new_slug = unique_slug(conn, title, exclude_id=row["id"])
            conn.execute(
                "UPDATE channels SET title = ?, description = ?, slug = ?, updated_at = ? WHERE id = ?",
                (
                    (title if title is not None else row["title"])[:200],
                    description.strip() if description is not None else row["description"],
                    new_slug,
                    now(),
                    row["id"],
                ),
            )
            self._index_channel(conn, row["id"])
            return self._channel(self._channel_row(conn, new_slug))

    def delete_channel(self, slug: str, delete_orphans: bool = False) -> dict:
        """Delete a channel. Its blocks stay in the library unless delete_orphans is set,
        in which case blocks that were connected only to this channel are deleted too."""
        doomed: list[int] = []
        with self.db.connect() as conn:
            row = self._channel_row(conn, slug)
            if delete_orphans:
                doomed = [
                    r["block_id"]
                    for r in conn.execute(
                        "SELECT c.block_id FROM connections c WHERE c.channel_id = ? AND c.block_id IS NOT NULL "
                        "AND NOT EXISTS (SELECT 1 FROM connections o WHERE o.block_id = c.block_id AND o.channel_id <> ?)",
                        (row["id"], row["id"]),
                    )
                ]
            conn.execute("DELETE FROM search WHERE rowid = ?", (row["id"] * 2 + 1,))
            conn.execute("DELETE FROM channels WHERE id = ?", (row["id"],))
        for block_id in doomed:
            self.delete_block(block_id)
        return {"deleted": slug, "blocks_deleted": len(doomed)}

    def list_channels(self, sort: str = "updated", preview: int = 0) -> list[dict]:
        order = {
            "updated": "ch.updated_at DESC, ch.id DESC",
            "created": "ch.created_at DESC, ch.id DESC",
            "title": "ch.title COLLATE NOCASE ASC",
        }.get(sort, "ch.updated_at DESC, ch.id DESC")
        with self.db.connect() as conn:
            channels = [self._channel(r) for r in conn.execute(self._CHANNEL_SQL + f"ORDER BY {order}")]
            if preview > 0:
                for channel in channels:
                    channel["preview"] = self._contents(conn, channel["id"], 0, preview, "desc")
            return channels

    def _touch(self, conn: sqlite3.Connection, channel_id: int) -> None:
        conn.execute("UPDATE channels SET updated_at = ? WHERE id = ?", (now(), channel_id))

    # ---- contents -------------------------------------------------------

    def _contents(self, conn: sqlite3.Connection, channel_id: int, offset: int, limit: int, sort: str) -> list[dict]:
        direction = "ASC" if sort == "asc" else "DESC"
        rows = conn.execute(
            f"SELECT id, block_id, child_id, created_at FROM connections WHERE channel_id = ? "
            f"ORDER BY position {direction}, id {direction} LIMIT ? OFFSET ?",
            (channel_id, limit, offset),
        ).fetchall()
        block_ids = [r["block_id"] for r in rows if r["block_id"] is not None]
        child_ids = [r["child_id"] for r in rows if r["child_id"] is not None]
        blocks = {
            r["id"]: r
            for r in conn.execute(
                f"SELECT * FROM blocks WHERE id IN ({','.join('?' * len(block_ids))})", block_ids
            )
        } if block_ids else {}
        children = {
            r["id"]: r
            for r in conn.execute(
                self._CHANNEL_SQL + f"WHERE ch.id IN ({','.join('?' * len(child_ids))})", child_ids
            )
        } if child_ids else {}
        items = []
        for r in rows:
            if r["block_id"] is not None and r["block_id"] in blocks:
                item = self._block(blocks[r["block_id"]])
            elif r["child_id"] is not None and r["child_id"] in children:
                item = self._channel(children[r["child_id"]])
            else:
                continue
            item["connection_id"] = r["id"]
            item["connected_at"] = r["created_at"]
            items.append(item)
        return items

    def channel_contents(self, slug: str, offset: int = 0, limit: int = 60, sort: str = "desc") -> dict:
        with self.db.connect() as conn:
            row = self._channel_row(conn, slug)
            return {
                "items": self._contents(conn, row["id"], max(offset, 0), min(max(limit, 1), 200), sort),
                "total": row["count"],
            }

    def reorder(self, slug: str, connection_id: int, before: int | None = None, after: int | None = None) -> None:
        """Move one connection within the channel's newest-first order: to just before `before`,
        or just after `after`. With neither it goes to the very end."""
        with self.db.connect() as conn:
            row = self._channel_row(conn, slug)
            ids = [
                r["id"]
                for r in conn.execute(
                    "SELECT id FROM connections WHERE channel_id = ? ORDER BY position DESC, id DESC", (row["id"],)
                )
            ]
            if connection_id not in ids:
                raise NotFound("that item is not in this channel")
            ids.remove(connection_id)
            if before in ids:
                index = ids.index(before)
            elif after in ids:
                index = ids.index(after) + 1
            else:
                index = len(ids)
            ids.insert(index, connection_id)
            total = len(ids)
            conn.executemany(
                "UPDATE connections SET position = ? WHERE id = ?",
                [(total - i, cid) for i, cid in enumerate(ids)],
            )
            self._touch(conn, row["id"])

    # ---- connections ----------------------------------------------------

    def _connect(self, conn: sqlite3.Connection, channel_id: int, *, block_id: int | None = None,
                 child_id: int | None = None, stamp: str | None = None) -> int:
        column = "block_id" if block_id is not None else "child_id"
        target = block_id if block_id is not None else child_id
        existing = conn.execute(
            f"SELECT id FROM connections WHERE channel_id = ? AND {column} = ?", (channel_id, target)
        ).fetchone()
        if existing:
            return existing["id"]
        position = conn.execute(
            "SELECT COALESCE(MAX(position), 0) + 1 FROM connections WHERE channel_id = ?", (channel_id,)
        ).fetchone()[0]
        cur = conn.execute(
            f"INSERT INTO connections(channel_id, {column}, position, created_at) VALUES (?, ?, ?, ?)",
            (channel_id, target, position, stamp or now()),
        )
        self._touch(conn, channel_id)
        return cur.lastrowid

    def connect(self, slug: str, block_id: int | None = None, child: str | None = None) -> dict:
        if (block_id is None) == (child is None):
            raise Invalid("connect exactly one thing: a block or a channel")
        with self.db.connect() as conn:
            channel = self._channel_row(conn, slug)
            if block_id is not None:
                if conn.execute("SELECT 1 FROM blocks WHERE id = ?", (block_id,)).fetchone() is None:
                    raise NotFound(f"no block {block_id}")
                cid = self._connect(conn, channel["id"], block_id=block_id)
            else:
                other = self._channel_row(conn, child)
                if other["id"] == channel["id"]:
                    raise Invalid("a channel can't be connected to itself")
                cid = self._connect(conn, channel["id"], child_id=other["id"])
            return {"connection_id": cid, "channel": self._channel(self._channel_row(conn, slug))}

    def disconnect(self, slug: str, block_id: int | None = None, child: str | None = None) -> None:
        with self.db.connect() as conn:
            channel = self._channel_row(conn, slug)
            if block_id is not None:
                cur = conn.execute(
                    "DELETE FROM connections WHERE channel_id = ? AND block_id = ?", (channel["id"], block_id)
                )
            elif child is not None:
                other = self._channel_row(conn, child)
                cur = conn.execute(
                    "DELETE FROM connections WHERE channel_id = ? AND child_id = ?", (channel["id"], other["id"])
                )
            else:
                raise Invalid("disconnect a block or a channel")
            if cur.rowcount:
                self._touch(conn, channel["id"])

    # ---- blocks ---------------------------------------------------------

    def _insert_block(self, *, kind: str, channel: str | None = None, created_at: str | None = None,
                      meta: dict | None = None, **fields) -> dict:
        stamp = created_at or now()
        columns = {
            "kind": kind,
            "meta": json.dumps({k: v for k, v in (meta or {}).items() if v}, ensure_ascii=False),
            "created_at": stamp,
            "updated_at": stamp,
            **{k: v for k, v in fields.items() if v is not None},
        }
        with self.db.connect() as conn:
            channel_row = self._channel_row(conn, channel) if channel else None
            cur = conn.execute(
                f"INSERT INTO blocks({', '.join(columns)}) VALUES ({', '.join('?' * len(columns))})",
                list(columns.values()),
            )
            block_id = cur.lastrowid
            self._index_block(conn, block_id)
            connection_id = None
            if channel_row is not None:
                connection_id = self._connect(conn, channel_row["id"], block_id=block_id, stamp=stamp)
            block = self._block(conn.execute("SELECT * FROM blocks WHERE id = ?", (block_id,)).fetchone())
            if connection_id is not None:
                block["connection_id"] = connection_id
                block["connected_at"] = stamp
            return block

    def _require_channel(self, channel: str | None) -> None:
        if channel:
            with self.db.connect() as conn:
                self._channel_row(conn, channel)

    def add_text(self, content: str, *, title: str = "", description: str = "", source_url: str = "",
                 channel: str | None = None, created_at: str | None = None) -> dict:
        content = (content or "").strip()
        if not content:
            raise Invalid("nothing to add")
        return self._insert_block(kind="text", content=content, title=title.strip(), description=description.strip(),
                                  source_url=source_url.strip(), channel=channel, created_at=created_at)

    def _preview_image(self, http, url: str) -> dict:
        """Download a preview image for a link/embed and thumbnail it. Empty dict on any failure."""
        got = web.download_image(url, http, self.store.new_tmp)
        if not got:
            return {}
        tmp, mime = got
        ext = clean_ext(Path(web.urlparse(url).path).name, mime) or ".img"
        rel, _ = self.store.adopt(tmp, ext)
        derived = self.store.image_derivatives(rel, mime or "application/octet-stream")
        if not derived or not derived["thumb"]:
            if not self._file_in_use(rel):
                self.store.remove(rel)
            return {}
        return {"display": derived["display"] or rel, "thumb": derived["thumb"],
                "width": derived["width"], "height": derived["height"]}

    def add_url(self, url: str, *, title: str = "", description: str = "", image: str = "",
                channel: str | None = None, created_at: str | None = None, fetch_page: bool = True) -> dict:
        """Save a url: media hosts become embeds, direct files are downloaded, pages become links.
        With fetch_page=False the page itself is never requested; the caller's title/image are used."""
        url = (url or "").strip()
        if not re.match(r"^https?://\S+$", url, re.I):
            raise Invalid("that doesn't look like a web address")
        self._require_channel(channel)
        common = {"channel": channel, "created_at": created_at, "description": description.strip()}
        with web.client() as http:
            embed = web.embed_for(url, http)
            if embed:
                picture = (image and self._preview_image(http, image)) or (
                    self._preview_image(http, embed["thumbnail"]) if embed["thumbnail"] else {})
                return self._insert_block(
                    kind="media", title=title.strip() or embed["title"], source_url=url,
                    meta={"site": embed["site"], "author": embed["author"], "embed_src": embed["embed_src"]},
                    **picture, **common,
                )
            if not fetch_page:
                picture = self._preview_image(http, image) if image else {}
                return self._insert_block(kind="link", title=title.strip() or url, source_url=url,
                                          meta={"site": web.host_of(url)}, **picture, **common)
            got = web.fetch(url, http, self.store.new_tmp)
            if got.kind == "file":
                try:
                    return self.add_file(got.tmp, got.filename, got.mime, title=title, source_url=url, **common)
                finally:
                    got.tmp.unlink(missing_ok=True)
            if got.kind == "page":
                page = got.page or {}
                picture_url = image or page.get("image", "")
                picture = self._preview_image(http, picture_url) if picture_url else {}
                return self._insert_block(
                    kind="link", title=title.strip() or page.get("title") or url, source_url=url,
                    meta={"site": page.get("site"), "author": page.get("author"), "excerpt": page.get("excerpt"),
                          "final_url": got.url if got.url != url else ""},
                    **picture, **common,
                )
            # the fetch failed: keep the link anyway (with whatever the caller already knew)
            picture = self._preview_image(http, image) if image else {}
            return self._insert_block(
                kind="link", title=title.strip() or url, source_url=url,
                meta={"fetch_error": got.error}, **picture, **common,
            )

    def add_file(self, tmp: Path, filename: str, mime: str = "", *, title: str = "", description: str = "",
                 source_url: str = "", channel: str | None = None, created_at: str | None = None) -> dict:
        """Take ownership of a temp file and turn it into an image, media or attachment block."""
        self._require_channel(channel)
        filename = _clean_filename(filename)
        guessed = mimetypes.guess_type(filename)[0] if filename else None
        mime = (mime or "").split(";")[0].strip().lower()
        if not mime or mime in ("application/octet-stream", "binary/octet-stream"):
            mime = guessed or "application/octet-stream"
        rel, size = self.store.adopt(Path(tmp), clean_ext(filename, mime))
        if size == 0:
            if not self._file_in_use(rel):
                self.store.remove(rel)
            raise Invalid("that file is empty")
        fields: dict = {"file": rel, "filename": filename, "mime": mime, "size": size}
        kind = "attachment"
        if mime.startswith("image/") or mime == "application/octet-stream":
            derived = self.store.image_derivatives(rel, mime)
            if derived:
                kind = "image"
                fields.update(thumb=derived["thumb"], display=derived["display"], width=derived["width"],
                              height=derived["height"], mime=derived["mime"])
        if kind != "image":
            if mime.startswith("video/"):
                kind = "media"
                fields["thumb"] = self.store.video_poster(rel)
            elif mime.startswith("audio/"):
                kind = "media"
            else:
                fields["thumb"] = self.store.quicklook_thumb(rel, mime)
        return self._insert_block(kind=kind, title=title.strip(), description=description.strip(),
                                  source_url=source_url.strip(), channel=channel, created_at=created_at, **fields)

    def get_block(self, block_id: int) -> dict:
        with self.db.connect() as conn:
            row = conn.execute("SELECT * FROM blocks WHERE id = ?", (block_id,)).fetchone()
            if row is None:
                raise NotFound(f"no block {block_id}")
            block = self._block(row)
            block["connections"] = [
                {**self._channel(r), "connection_id": r["connection_id"], "connected_at": r["connected_at"]}
                for r in conn.execute(
                    "SELECT ch.*, (SELECT COUNT(*) FROM connections x WHERE x.channel_id = ch.id) AS count, "
                    "c.id AS connection_id, c.created_at AS connected_at "
                    "FROM connections c JOIN channels ch ON ch.id = c.channel_id "
                    "WHERE c.block_id = ? ORDER BY c.created_at DESC, c.id DESC",
                    (block_id,),
                )
            ]
            return block

    def update_block(self, block_id: int, title: str | None = None, description: str | None = None,
                     content: str | None = None) -> dict:
        with self.db.connect() as conn:
            row = conn.execute("SELECT * FROM blocks WHERE id = ?", (block_id,)).fetchone()
            if row is None:
                raise NotFound(f"no block {block_id}")
            if content is not None and row["kind"] == "text" and not content.strip():
                raise Invalid("a text block can't be empty")
            conn.execute(
                "UPDATE blocks SET title = ?, description = ?, content = ?, updated_at = ? WHERE id = ?",
                (
                    title.strip() if title is not None else row["title"],
                    description.strip() if description is not None else row["description"],
                    content.strip() if content is not None and row["kind"] == "text" else row["content"],
                    now(),
                    block_id,
                ),
            )
            self._index_block(conn, block_id)
        return self.get_block(block_id)

    def _file_in_use(self, rel: str) -> bool:
        with self.db.connect() as conn:
            return conn.execute(
                "SELECT 1 FROM blocks WHERE file = ? OR thumb = ? OR display = ? LIMIT 1", (rel, rel, rel)
            ).fetchone() is not None

    def delete_block(self, block_id: int) -> None:
        with self.db.connect() as conn:
            row = conn.execute("SELECT * FROM blocks WHERE id = ?", (block_id,)).fetchone()
            if row is None:
                raise NotFound(f"no block {block_id}")
            for r in conn.execute("SELECT DISTINCT channel_id FROM connections WHERE block_id = ?", (block_id,)):
                self._touch(conn, r["channel_id"])
            conn.execute("DELETE FROM search WHERE rowid = ?", (block_id * 2,))
            conn.execute("DELETE FROM blocks WHERE id = ?", (block_id,))
        # files are shared between identical uploads: only remove what nothing else points at
        for rel in {row["file"], row["thumb"], row["display"]} - {""}:
            if not self._file_in_use(rel):
                self.store.remove(rel)

    def list_blocks(self, offset: int = 0, limit: int = 60, kind: str = "", unconnected: bool = False) -> dict:
        where, params = [], []
        if kind in BLOCK_KINDS:
            where.append("b.kind = ?")
            params.append(kind)
        if unconnected:
            where.append("NOT EXISTS (SELECT 1 FROM connections c WHERE c.block_id = b.id)")
        clause = ("WHERE " + " AND ".join(where)) if where else ""
        with self.db.connect() as conn:
            total = conn.execute(f"SELECT COUNT(*) FROM blocks b {clause}", params).fetchone()[0]
            rows = conn.execute(
                f"SELECT b.* FROM blocks b {clause} ORDER BY b.created_at DESC, b.id DESC LIMIT ? OFFSET ?",
                [*params, min(max(limit, 1), 200), max(offset, 0)],
            ).fetchall()
            return {"items": [self._block(r) for r in rows], "total": total}

    # ---- search ---------------------------------------------------------

    def search(self, query: str, offset: int = 0, limit: int = 60) -> dict:
        words = re.findall(r"\w+", query or "", flags=re.UNICODE)
        empty = {"channels": [], "items": [], "total": 0}
        if not words:
            return empty
        match = " ".join(f'"{w}"*' for w in words[:12])
        with self.db.connect() as conn:
            try:
                hits = [
                    r[0]
                    for r in conn.execute(
                        "SELECT rowid FROM search WHERE search MATCH ? ORDER BY bm25(search, 6.0, 1.0) LIMIT 2000",
                        (match,),
                    )
                ]
            except sqlite3.OperationalError:
                return empty
            channel_ids = [h // 2 for h in hits if h % 2 == 1][:60]
            block_ids = [h // 2 for h in hits if h % 2 == 0]
            page = block_ids[max(offset, 0): max(offset, 0) + min(max(limit, 1), 200)]
            channels = {
                r["id"]: r
                for r in conn.execute(
                    self._CHANNEL_SQL + f"WHERE ch.id IN ({','.join('?' * len(channel_ids))})", channel_ids
                )
            } if channel_ids else {}
            blocks = {
                r["id"]: r
                for r in conn.execute(f"SELECT * FROM blocks WHERE id IN ({','.join('?' * len(page))})", page)
            } if page else {}
            return {
                "channels": [self._channel(channels[i]) for i in channel_ids if i in channels],
                "items": [self._block(blocks[i]) for i in page if i in blocks],
                "total": len(block_ids),
            }

    # ---- imports --------------------------------------------------------

    def imported_block(self, source: str, remote_id: str) -> int | None:
        """Local id of a block imported earlier, if it still exists."""
        with self.db.connect() as conn:
            row = conn.execute(
                "SELECT b.id FROM imports i JOIN blocks b ON b.id = i.local_id "
                "WHERE i.source = ? AND i.kind = 'block' AND i.remote_id = ?", (source, remote_id),
            ).fetchone()
            return row["id"] if row else None

    def imported_channel(self, source: str, remote_id: str) -> str | None:
        """Local slug of a channel imported earlier, if it still exists."""
        with self.db.connect() as conn:
            row = conn.execute(
                "SELECT ch.slug FROM imports i JOIN channels ch ON ch.id = i.local_id "
                "WHERE i.source = ? AND i.kind = 'channel' AND i.remote_id = ?", (source, remote_id),
            ).fetchone()
            return row["slug"] if row else None

    def remember_import(self, source: str, kind: str, remote_id: str, local_id: int) -> None:
        with self.db.connect() as conn:
            conn.execute(
                "INSERT OR REPLACE INTO imports(source, kind, remote_id, local_id) VALUES (?, ?, ?, ?)",
                (source, kind, remote_id, local_id),
            )

    # ---- housekeeping ---------------------------------------------------

    def stats(self) -> dict:
        with self.db.connect() as conn:
            channels = conn.execute("SELECT COUNT(*) FROM channels").fetchone()[0]
            blocks = conn.execute("SELECT COUNT(*) FROM blocks").fetchone()[0]
            connections = conn.execute("SELECT COUNT(*) FROM connections").fetchone()[0]
            kinds = {r[0]: r[1] for r in conn.execute("SELECT kind, COUNT(*) FROM blocks GROUP BY kind")}
        size = sum(p.stat().st_size for p in self.home.rglob("*") if p.is_file())
        return {"channels": channels, "blocks": blocks, "connections": connections, "kinds": kinds,
                "bytes": size, "home": str(self.home)}

    def export_channel(self, slug: str, out: Path) -> Path:
        """Write a channel to a zip: contents.json, each note as markdown, each stored file."""
        channel = self.get_channel(slug)
        with self.db.connect() as conn:
            items = self._contents(conn, channel["id"], 0, 1_000_000, "desc")
        manifest = {"channel": {k: channel[k] for k in ("title", "slug", "description", "created_at", "updated_at")},
                    "exported_at": now(), "contents": []}
        with zipfile.ZipFile(out, "w", zipfile.ZIP_STORED) as archive:
            for item in items:
                if item["type"] == "channel":
                    manifest["contents"].append({"type": "channel", "title": item["title"], "slug": item["slug"]})
                    continue
                entry = {k: item[k] for k in ("id", "kind", "title", "description", "content", "source_url",
                                              "filename", "mime", "size", "width", "height", "meta",
                                              "created_at", "connected_at")}
                if item["kind"] == "text":
                    entry["path"] = f"notes/{item['id']}.md"
                    archive.writestr(entry["path"], item["content"], zipfile.ZIP_DEFLATED)
                elif item["file"]:
                    suffix = Path(item["file"]).suffix
                    name = _clean_filename(item["filename"]) or f"file{suffix}"
                    entry["path"] = f"files/{item['id']}-{name}"
                    archive.write(self.store.path(item["file"]), entry["path"])
                manifest["contents"].append(entry)
            archive.writestr("contents.json", json.dumps(manifest, indent=2, ensure_ascii=False), zipfile.ZIP_DEFLATED)
        return out
