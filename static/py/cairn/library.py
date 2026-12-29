"""The library: channels, blocks and the connections between them.

Everything the HTTP layer and the command line do goes through this class.
"""

from __future__ import annotations

import json
import mimetypes
import re
import sqlite3
import threading
import zipfile
from pathlib import Path

from markdown_it import MarkdownIt

from . import store as store_mod, web
from .db import Database, now, unique_slug
from .store import Store, clean_ext

HUES = 6
# Video containers and codecs browsers can play as they are; anything else gets a converted copy.
PLAYABLE_VIDEO = {"video/mp4", "video/webm", "video/quicktime", "video/ogg", "video/x-m4v"}
PLAYABLE_VCODECS = {"h264", "hevc", "vp8", "vp9", "av1", "theora", ""}
BLOCK_KINDS = ("image", "text", "link", "media", "attachment")
KIND_WORDS = {"image": "image", "images": "image", "img": "image", "text": "text", "note": "text", "notes": "text",
              "link": "link", "links": "link", "media": "media", "video": "media", "audio": "media",
              "file": "attachment", "files": "attachment", "attachment": "attachment", "pdf": "attachment"}
SEARCH_SORTS = ("relevance", "newest", "oldest")
PRIME = 1000003


def parse_query(q: str) -> dict:
    """Split a search into words, quoted phrases, OR alternatives, -exclusions and filters
    (kind:image, in:channel-slug)."""
    out = {"groups": [], "exclude": [], "kind": "", "channel": ""}
    join_next = False
    for neg, phrase, word in re.findall(r'(-?)"([^"]*)"|(\S+)', q or ""):
        if word:
            low = word.lower()
            if word == "OR":
                join_next = bool(out["groups"])
                continue
            if word.startswith("-") and len(word) > 1:
                neg, word = "-", word[1:]
            elif ":" in word and low.split(":", 1)[0] in ("kind", "type", "is"):
                out["kind"] = KIND_WORDS.get(low.split(":", 1)[1], out["kind"])
                continue
            elif low.startswith("in:") and len(word) > 3:
                out["channel"] = word[3:]
                continue
        tokens = re.findall(r"\w+", phrase if phrase else word, flags=re.UNICODE)
        if not tokens:
            continue
        term = f'"{tokens[0]}"*' if len(tokens) == 1 and not phrase else '"' + " ".join(tokens) + '"'
        if neg:
            out["exclude"].append(term)
        elif join_next:
            out["groups"][-1].append(term)
        else:
            out["groups"].append([term])
        join_next = False
    out["groups"] = out["groups"][:12]
    return out


def fts_expression(groups: list[list[str]]) -> str:
    return " AND ".join("(" + " OR ".join(g) + ")" if len(g) > 1 else g[0] for g in groups)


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
        d["srcset"] = self._srcset(d)
        if d["kind"] == "text":
            d["html"] = self.render(d["content"])
        d["description_html"] = self.render(d["description"]) if d["description"] else ""
        d["host"] = web.host_of(d["source_url"])
        return d

    def _srcset(self, d: dict) -> str:
        """Thumbnail and 1280px copy: tiles never need more (the viewer opens the full image),
        and leaving the multi-megabyte original out keeps grids fast at any zoom."""
        w, h = d.get("width") or 0, d.get("height") or 0
        if d["kind"] != "image" or not d["thumb"] or not d["file"] or not w or not h:
            return ""
        if d.get("mime") in ("image/svg+xml", "image/gif") or (d["meta"] or {}).get("animated"):
            return ""
        side = max(w, h)
        width_at = lambda px: max(1, round(w * min(1, px / side)))
        parts = [f"{d['thumb_url']} {width_at(store_mod.THUMB_PX)}w"]
        if side > store_mod.THUMB_PX * 1.25:
            stem = Path(d["file"]).stem
            parts.append(f"/files/m/{stem[:2]}/{stem}.webp {width_at(store_mod.MEDIUM_PX)}w")
        return ", ".join(parts) if len(parts) > 1 else ""

    def warm_media(self) -> threading.Thread:
        """Make any missing 1280px copies in the background, so tiles never wait for one."""
        def run():
            with self.db.connect() as conn:
                rows = conn.execute("SELECT file, width, height, mime, meta FROM blocks WHERE kind = 'image' AND file != ''").fetchall()
            for r in rows:
                if r["mime"] in ("image/svg+xml", "image/gif") or max(r["width"] or 0, r["height"] or 0) <= store_mod.THUMB_PX * 1.25:
                    continue
                self.store.medium(r["file"])
        t = threading.Thread(target=run, daemon=True, name="cairn-warm-media")
        t.start()
        return t

    def medium_file(self, stem: str) -> str:
        """Make (once) and return the 1280px copy for the image whose file is named stem."""
        with self.db.connect() as conn:
            row = conn.execute("SELECT file FROM blocks WHERE kind = 'image' AND file LIKE ? LIMIT 1",
                               (f"%/{stem}.%",)).fetchone()
        return self.store.medium(row["file"]) if row else ""

    def _channel(self, row: sqlite3.Row) -> dict:
        d = dict(row)
        d["type"] = "channel"
        d["hue"] = d["id"] % HUES
        d["pinned"] = bool(d.get("pinned_at"))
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
        reader = conn.execute("SELECT markdown FROM readers WHERE block_id = ?", (block_id,)).fetchone()
        parts = [r["description"], r["content"], r["source_url"], r["filename"],
                 meta.get("site", ""), meta.get("author", ""), meta.get("excerpt", ""),
                 reader["markdown"] if reader else ""]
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
            channels = [self._channel(r) for r in conn.execute(
                self._CHANNEL_SQL + f"ORDER BY (ch.pinned_at = '') ASC, ch.pinned_at DESC, {order}")]
            if preview > 0:
                for channel in channels:
                    channel["preview"] = self._contents(conn, channel["id"], 0, preview, "desc")
            return channels

    def _touch(self, conn: sqlite3.Connection, channel_id: int) -> None:
        conn.execute("UPDATE channels SET updated_at = ? WHERE id = ?", (now(), channel_id))

    # ---- contents -------------------------------------------------------

    # How a channel's contents can be ordered. "position" is the hand-arranged order (newest first).
    ORDERS = {
        "position": "c.position DESC, c.id DESC",
        "position-asc": "c.position ASC, c.id ASC",
        "newest": "c.created_at DESC, c.id DESC",
        "oldest": "c.created_at ASC, c.id ASC",
        "updated": "COALESCE(b.updated_at, ch.updated_at) DESC, c.id DESC",
        "title": "LOWER(COALESCE(NULLIF(b.title, ''), NULLIF(b.filename, ''), NULLIF(b.source_url, ''), "
                 "b.content, ch.title)) ASC, c.id ASC",
        "connections": "(SELECT COUNT(*) FROM connections o WHERE (c.block_id IS NOT NULL AND o.block_id = c.block_id) "
                       "OR (c.child_id IS NOT NULL AND o.child_id = c.child_id)) DESC, c.position DESC",
        "random": f"(c.id * :seed) % {PRIME}, c.id",
    }

    def _contents(self, conn: sqlite3.Connection, channel_id: int, offset: int, limit: int, sort: str,
                  order: str = "", seed: int = 1) -> list[dict]:
        clause = self.ORDERS.get(order) or self.ORDERS["position-asc" if sort == "asc" else "position"]
        if order != "random":  # pinned items lead every order except a shuffle
            clause = "(c.pinned_at = '') ASC, c.pinned_at DESC, " + clause
        rows = conn.execute(
            "SELECT c.id, c.block_id, c.child_id, c.created_at, c.pinned_at FROM connections c "
            "LEFT JOIN blocks b ON b.id = c.block_id LEFT JOIN channels ch ON ch.id = c.child_id "
            f"WHERE c.channel_id = :channel ORDER BY {clause} LIMIT :limit OFFSET :offset",
            {"channel": channel_id, "limit": limit, "offset": offset, "seed": max(int(seed), 1) % PRIME or 1},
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
        counts = {}
        if block_ids:
            counts.update({("block", r[0]): r[1] for r in conn.execute(
                f"SELECT block_id, COUNT(*) FROM connections WHERE block_id IN ({','.join('?' * len(block_ids))}) "
                "GROUP BY block_id", block_ids)})
        if child_ids:
            counts.update({("channel", r[0]): r[1] for r in conn.execute(
                f"SELECT child_id, COUNT(*) FROM connections WHERE child_id IN ({','.join('?' * len(child_ids))}) "
                "GROUP BY child_id", child_ids)})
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
            item["connections_count"] = counts.get((item["type"], item["id"]), 1)
            item["pinned"] = bool(r["pinned_at"])
            items.append(item)
        return items

    def channel_contents(self, slug: str, offset: int = 0, limit: int = 60, sort: str = "desc",
                         order: str = "", seed: int = 1) -> dict:
        if order and order not in self.ORDERS:
            raise Invalid(f"unknown order '{order}'")
        with self.db.connect() as conn:
            row = self._channel_row(conn, slug)
            return {
                "items": self._contents(conn, row["id"], max(offset, 0), min(max(limit, 1), 200), sort, order, seed),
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
                block = self._insert_block(
                    kind="link", title=title.strip() or page.get("title") or url, source_url=url,
                    meta={"site": page.get("site"), "author": page.get("author"), "excerpt": page.get("excerpt"),
                          "final_url": got.url if got.url != url else ""},
                    **picture, **common,
                )
                if self._save_reader(block["id"], web.extract_article(got.markup, got.url)):
                    block["has_reader"] = True
                return block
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
        meta: dict = {}
        convert = False
        kind = "attachment"
        if mime.startswith("image/") or mime == "application/octet-stream":
            derived = self.store.image_derivatives(rel, mime)
            if derived:
                kind = "image"
                fields.update(thumb=derived["thumb"], display=derived["display"], width=derived["width"],
                              height=derived["height"], mime=derived["mime"])
                if derived.get("animated"):
                    meta["animated"] = True
                elif max(derived["width"] or 0, derived["height"] or 0) > store_mod.THUMB_PX * 1.25:
                    threading.Thread(target=self.store.medium, args=(rel,), daemon=True).start()
        if kind != "image":
            if mime.startswith("video/"):
                kind = "media"
                fields["thumb"] = self.store.video_poster(rel)
                info = self.store.media_info(rel)
                if info.get("width"):
                    fields.update(width=info["width"], height=info["height"])
                meta["duration"] = info.get("duration")
                convert = mime not in PLAYABLE_VIDEO or info.get("vcodec", "") not in PLAYABLE_VCODECS
                if convert:
                    meta["converting"] = True
            elif mime.startswith("audio/"):
                kind = "media"
                meta["duration"] = self.store.media_info(rel).get("duration")
            else:
                fields["thumb"] = self.store.quicklook_thumb(rel, mime)
        block = self._insert_block(kind=kind, title=title.strip(), description=description.strip(), meta=meta,
                                   source_url=source_url.strip(), channel=channel, created_at=created_at, **fields)
        if convert:
            self._convert_later(block["id"], rel)
        return block

    def _convert_later(self, block_id: int, rel: str) -> None:
        """Make a browser-playable copy of a video in the background; the block shows it when ready."""
        def work():
            copy = self.store.playable_copy(rel)
            with self.db.connect() as conn:
                row = conn.execute("SELECT meta FROM blocks WHERE id = ? AND file = ?", (block_id, rel)).fetchone()
                if row is None:
                    if copy and not self._file_in_use(copy):
                        self.store.remove(copy)
                    return
                meta = json.loads(row["meta"] or "{}")
                meta.pop("converting", None)
                if not copy:
                    meta["convert_failed"] = True
                conn.execute("UPDATE blocks SET display = ?, meta = ? WHERE id = ?",
                             (copy or "", json.dumps(meta, ensure_ascii=False), block_id))
        thread = threading.Thread(target=work, name=f"convert-{block_id}", daemon=True)
        self.converting = getattr(self, "converting", [])
        self.converting.append(thread)
        thread.start()

    def media_details(self, block_id: int) -> dict:
        """Fill in duration (and size) for audio and video saved before cairn recorded them."""
        with self.db.connect() as conn:
            row = conn.execute("SELECT * FROM blocks WHERE id = ?", (block_id,)).fetchone()
        if row is None:
            raise NotFound(f"no block {block_id}")
        meta = json.loads(row["meta"] or "{}")
        if row["kind"] == "media" and row["file"] and "duration" not in meta:
            info = self.store.media_info(row["file"])
            meta["duration"] = info.get("duration")
            with self.db.connect() as conn:
                conn.execute("UPDATE blocks SET meta = ?, width = COALESCE(width, ?), height = COALESCE(height, ?) WHERE id = ?",
                             (json.dumps(meta, ensure_ascii=False), info.get("width"), info.get("height"), block_id))
        return self.get_block(block_id)

    def get_block(self, block_id: int) -> dict:
        with self.db.connect() as conn:
            row = conn.execute("SELECT * FROM blocks WHERE id = ?", (block_id,)).fetchone()
            if row is None:
                raise NotFound(f"no block {block_id}")
            block = self._block(row)
            reader = conn.execute("SELECT * FROM readers WHERE block_id = ?", (block_id,)).fetchone()
            block["reader"] = ({"html": self.render(reader["markdown"]), "words": reader["words"],
                                "fetched_at": reader["fetched_at"]} if reader and reader["markdown"] else None)
            block["reader_error"] = reader["error"] if reader and not reader["markdown"] else ""
            block["connections"] = [
                {**self._channel(r), "connection_id": r["connection_id"], "connected_at": r["connected_at"],
                 "pinned_here": bool(r["pinned_here"])}
                for r in conn.execute(
                    "SELECT ch.*, (SELECT COUNT(*) FROM connections x WHERE x.channel_id = ch.id) AS count, "
                    "c.id AS connection_id, c.created_at AS connected_at, c.pinned_at AS pinned_here "
                    "FROM connections c JOIN channels ch ON ch.id = c.channel_id "
                    "WHERE c.block_id = ? ORDER BY c.created_at DESC, c.id DESC",
                    (block_id,),
                )
            ]
            return block

    def _save_reader(self, block_id: int, markdown: str, error: str = "") -> bool:
        """Store (or replace) a link's reader text and re-index it. Returns whether there is text."""
        with self.db.connect() as conn:
            conn.execute(
                "INSERT OR REPLACE INTO readers(block_id, markdown, words, error, fetched_at) VALUES (?, ?, ?, ?, ?)",
                (block_id, markdown, len(markdown.split()), "" if markdown else (error or "no article text found"), now()),
            )
            self._index_block(conn, block_id)
        return bool(markdown)

    def fetch_reader(self, block_id: int) -> dict:
        """Fetch a link's page again and pull out its article text (for links saved before Reader existed)."""
        with self.db.connect() as conn:
            row = conn.execute("SELECT kind, source_url FROM blocks WHERE id = ?", (block_id,)).fetchone()
        if row is None:
            raise NotFound(f"no block {block_id}")
        if row["kind"] != "link" or not row["source_url"]:
            raise Invalid("only links have a reader view")
        with web.client() as http:
            got = web.fetch(row["source_url"], http, self.store.new_tmp)
        if got.kind == "file" and got.tmp:
            got.tmp.unlink(missing_ok=True)
        if got.kind == "error":
            self._save_reader(block_id, "", f"couldn't reach the page ({got.error})")
        elif got.kind != "page":
            self._save_reader(block_id, "", "the address is a file, not a page")
        else:
            self._save_reader(block_id, web.extract_article(got.markup, got.url))
        return self.get_block(block_id)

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
                if rel == row["file"] and row["kind"] == "image":
                    self.store.remove(self.store._derived(rel, "m"))  # its 1280px copy, if one was made

    FEED_GAP_S = 30 * 60

    def feed(self, offset: int = 0, limit: int = 12) -> dict:
        """Recent activity as stories, like "You connected 21 images to sariverse": connections
        to the same channel made within half an hour of each other form one story."""
        from datetime import datetime
        stamp = lambda t: datetime.fromisoformat(t.replace("Z", "+00:00")).timestamp()
        with self.db.connect() as conn:
            rows = conn.execute(
                "SELECT c.channel_id, c.block_id, c.child_id, c.created_at FROM connections c "
                "ORDER BY c.created_at DESC, c.id DESC LIMIT 5000").fetchall()
            stories: list[dict] = []
            for r in rows:
                last = stories[-1] if stories else None
                if (last and last["channel_id"] == r["channel_id"] and (last["child"] is None) == (r["child_id"] is None)
                        and last["oldest"] - stamp(r["created_at"]) <= self.FEED_GAP_S):
                    last["ids"].append(r["block_id"] or r["child_id"])
                    last["oldest"] = stamp(r["created_at"])
                    continue
                stories.append({"channel_id": r["channel_id"], "child": r["child_id"], "at": r["created_at"],
                                "oldest": stamp(r["created_at"]), "ids": [r["block_id"] or r["child_id"]]})
            total = len(stories)
            page = stories[max(offset, 0): max(offset, 0) + min(max(limit, 1), 50)]
            out = []
            for st in page:
                channel = conn.execute("SELECT * FROM channels WHERE id = ?", (st["channel_id"],)).fetchone()
                if not channel:
                    continue
                shown = st["ids"][:24]
                if st["child"] is None:
                    marks = ",".join("?" * len(shown))
                    found = {r["id"]: self._block(r) for r in conn.execute(f"SELECT * FROM blocks WHERE id IN ({marks})", shown)}
                    items = [found[i] for i in shown if i in found]
                    kinds = {b["kind"] for b in items}
                    noun = {"image": "image", "text": "text", "link": "link", "media": "video",
                            "attachment": "file"}.get(next(iter(kinds)), "block") if len(kinds) == 1 else "block"
                else:
                    items = [self._channel(r) for r in conn.execute(
                        self._CHANNEL_SQL + f"WHERE ch.id IN ({','.join('?' * len(shown))})", shown)]
                    noun = "channel"
                count = len(st["ids"])
                out.append({"channel": self._channel(channel), "at": st["at"], "count": count,
                            "noun": noun if count == 1 else noun + "s", "items": items})
            return {"stories": out, "total": total}

    def list_blocks(self, offset: int = 0, limit: int = 60, kind: str = "", unconnected: bool = False,
                    order: str = "newest", seed: int = 1) -> dict:
        where, params = [], []
        if kind in BLOCK_KINDS:
            where.append("b.kind = ?")
            params.append(kind)
        if unconnected:
            where.append("NOT EXISTS (SELECT 1 FROM connections c WHERE c.block_id = b.id)")
        clause = ("WHERE " + " AND ".join(where)) if where else ""
        sorting = {
            "newest": "b.created_at DESC, b.id DESC",
            "oldest": "b.created_at ASC, b.id ASC",
            "updated": "b.updated_at DESC, b.id DESC",
            "title": "COALESCE(NULLIF(b.title, ''), b.filename, '') COLLATE NOCASE ASC, b.id DESC",
            "connections": "(SELECT COUNT(*) FROM connections c WHERE c.block_id = b.id) DESC, b.created_at DESC, b.id DESC",
            "random": f"(b.id * {max(int(seed), 1) % PRIME or 1}) % {PRIME}, b.id",
        }.get(order, "b.created_at DESC, b.id DESC")
        with self.db.connect() as conn:
            total = conn.execute(f"SELECT COUNT(*) FROM blocks b {clause}", params).fetchone()[0]
            rows = conn.execute(
                f"SELECT b.*, (SELECT COUNT(*) FROM connections c WHERE c.block_id = b.id) AS n_conn "
                f"FROM blocks b {clause} ORDER BY {sorting} LIMIT ? OFFSET ?",
                [*params, min(max(limit, 1), 200), max(offset, 0)],
            ).fetchall()
            items = []
            for r in rows:
                item = self._block(r)
                item["connections_count"] = r["n_conn"]
                items.append(item)
            return {"items": items, "total": total}

    def random_block(self) -> dict:
        with self.db.connect() as conn:
            row = conn.execute("SELECT id FROM blocks ORDER BY RANDOM() LIMIT 1").fetchone()
        if row is None:
            raise NotFound("the library is empty")
        return {"id": row["id"]}

    # ---- search ---------------------------------------------------------

    def search(self, query: str, offset: int = 0, limit: int = 60, kind: str = "", channel: str = "",
               sort: str = "relevance") -> dict:
        """Words match as prefixes, "quoted phrases" exactly, `a OR b` either, -word excludes.
        kind:image and in:channel-slug in the query filter like the matching parameters."""
        parsed = parse_query(query)
        kind = KIND_WORDS.get((kind or "").lower(), "") or parsed["kind"]
        channel = channel or parsed["channel"]
        sort = sort if sort in SEARCH_SORTS else "relevance"
        filters = {"kind": kind, "channel": channel}
        empty = {"channels": [], "items": [], "total": 0, "filters": filters}
        match = fts_expression(parsed["groups"])
        if not (match or kind or channel):
            return empty
        offset, limit = max(offset, 0), min(max(limit, 1), 200)
        where, params = [], {}
        if match:
            where.append("search MATCH :match AND s.rowid % 2 = 0")
            params["match"] = match
        if kind:
            where.append("b.kind = :kind")
            params["kind"] = kind
        if parsed["exclude"]:
            where.append("b.id * 2 NOT IN (SELECT rowid FROM search WHERE search MATCH :exclude)")
            params["exclude"] = " OR ".join(parsed["exclude"])
        with self.db.connect() as conn:
            if channel:
                row = conn.execute("SELECT id, title FROM channels WHERE slug = ?", (channel,)).fetchone()
                if row is None:
                    return {**empty, "filters": {**filters, "channel_missing": True}}
                where.append("EXISTS (SELECT 1 FROM connections c WHERE c.block_id = b.id AND c.channel_id = :cid)")
                params["cid"] = row["id"]
                filters["channel_title"] = row["title"]
            source = "search s JOIN blocks b ON b.id = s.rowid / 2" if match else "blocks b"
            order = {"newest": "b.created_at DESC, b.id DESC", "oldest": "b.created_at ASC, b.id ASC"}.get(
                sort, "bm25(search, 6.0, 1.0)" if match else "b.created_at DESC, b.id DESC")
            snip = "snippet(search, 1, char(2), char(3), '…', 14)" if match else "''"
            clause = " AND ".join(where)
            try:
                total = conn.execute(f"SELECT COUNT(*) FROM {source} WHERE {clause}", params).fetchone()[0]
                rows = conn.execute(
                    f"SELECT b.*, {snip} AS snip FROM {source} WHERE {clause} ORDER BY {order} "
                    f"LIMIT :limit OFFSET :offset", {**params, "limit": limit, "offset": offset},
                ).fetchall()
                channels = []
                if match and not (kind or channel) and offset == 0:
                    channel_ids = [r[0] // 2 for r in conn.execute(
                        "SELECT rowid FROM search WHERE search MATCH ? AND rowid % 2 = 1 "
                        "ORDER BY bm25(search, 6.0, 1.0) LIMIT 60", (match,))]
                    found = {r["id"]: r for r in conn.execute(
                        self._CHANNEL_SQL + f"WHERE ch.id IN ({','.join('?' * len(channel_ids))})", channel_ids)
                    } if channel_ids else {}
                    channels = [self._channel(found[i]) for i in channel_ids if i in found]
            except sqlite3.OperationalError:
                return empty
            items = []
            for r in rows:
                block = self._block({k: r[k] for k in r.keys() if k != "snip"})
                block["snippet"] = r["snip"] or ""
                items.append(block)
            return {"channels": channels, "items": items, "total": total, "filters": filters}

    # ---- folders and pins -----------------------------------------------

    def list_folders(self) -> list[dict]:
        with self.db.connect() as conn:
            return [dict(r) for r in conn.execute(
                "SELECT f.*, (SELECT COUNT(*) FROM channels ch WHERE ch.folder_id = f.id) AS count "
                "FROM folders f ORDER BY f.position, f.name COLLATE NOCASE")]

    def create_folder(self, name: str) -> dict:
        name = " ".join((name or "").split())[:120]
        if not name:
            raise Invalid("a folder needs a name")
        with self.db.connect() as conn:
            position = conn.execute("SELECT COALESCE(MAX(position), 0) + 1 FROM folders").fetchone()[0]
            folder_id = conn.execute("INSERT INTO folders(name, position, created_at) VALUES (?, ?, ?)",
                                     (name, position, now())).lastrowid
        return next(f for f in self.list_folders() if f["id"] == folder_id)

    def update_folder(self, folder_id: int, name: str | None = None, position: int | None = None) -> dict:
        with self.db.connect() as conn:
            row = conn.execute("SELECT * FROM folders WHERE id = ?", (folder_id,)).fetchone()
            if row is None:
                raise NotFound(f"no folder {folder_id}")
            if name is not None:
                name = " ".join(name.split())[:120]
                if not name:
                    raise Invalid("a folder needs a name")
            conn.execute("UPDATE folders SET name = ?, position = ? WHERE id = ?",
                         (name or row["name"], row["position"] if position is None else position, folder_id))
        return next(f for f in self.list_folders() if f["id"] == folder_id)

    def delete_folder(self, folder_id: int) -> None:
        """The folder goes; its channels stay, outside any folder."""
        with self.db.connect() as conn:
            conn.execute("UPDATE channels SET folder_id = NULL WHERE folder_id = ?", (folder_id,))
            if not conn.execute("DELETE FROM folders WHERE id = ?", (folder_id,)).rowcount:
                raise NotFound(f"no folder {folder_id}")

    def set_channel_folder(self, slug: str, folder_id: int | None) -> dict:
        with self.db.connect() as conn:
            row = self._channel_row(conn, slug)
            if folder_id is not None and conn.execute("SELECT 1 FROM folders WHERE id = ?", (folder_id,)).fetchone() is None:
                raise NotFound(f"no folder {folder_id}")
            conn.execute("UPDATE channels SET folder_id = ? WHERE id = ?", (folder_id, row["id"]))
        return self.get_channel(slug)

    def pin_channel(self, slug: str, pinned: bool) -> dict:
        with self.db.connect() as conn:
            row = self._channel_row(conn, slug)
            conn.execute("UPDATE channels SET pinned_at = ? WHERE id = ?", (now() if pinned else "", row["id"]))
        return self.get_channel(slug)

    def pin(self, slug: str, block_ids: list[int] = (), children: list[str] = (), pinned: bool = True) -> int:
        """Pin blocks (or channels) to the top of a channel, or unpin them."""
        stamp = now() if pinned else ""
        with self.db.connect() as conn:
            channel = self._channel_row(conn, slug)
            done = 0
            for block_id in block_ids:
                done += conn.execute("UPDATE connections SET pinned_at = ? WHERE channel_id = ? AND block_id = ?",
                                     (stamp, channel["id"], block_id)).rowcount
            for child in children:
                other = self._channel_row(conn, child)
                done += conn.execute("UPDATE connections SET pinned_at = ? WHERE channel_id = ? AND child_id = ?",
                                     (stamp, channel["id"], other["id"])).rowcount
            return done

    # ---- many blocks at once --------------------------------------------

    BULK_ACTIONS = ("connect", "disconnect", "delete", "pin", "unpin")

    def bulk(self, action: str, block_ids: list[int], channel: str = "") -> dict:
        if action not in self.BULK_ACTIONS:
            raise Invalid(f"unknown action '{action}'")
        block_ids = list(dict.fromkeys(int(b) for b in block_ids))[:5000]
        if not block_ids:
            raise Invalid("select some blocks first")
        if action in ("connect", "disconnect", "pin", "unpin") and not channel:
            raise Invalid("choose a channel")
        done = 0
        if action == "delete":
            for block_id in block_ids:
                try:
                    self.delete_block(block_id)
                    done += 1
                except NotFound:
                    pass
        elif action in ("pin", "unpin"):
            done = self.pin(channel, block_ids=block_ids, pinned=action == "pin")
        else:
            with self.db.connect() as conn:
                target = self._channel_row(conn, channel)
                existing = {r[0] for r in conn.execute(
                    f"SELECT id FROM blocks WHERE id IN ({','.join('?' * len(block_ids))})", block_ids)}
                for block_id in block_ids:
                    if block_id not in existing:
                        continue
                    if action == "connect":
                        self._connect(conn, target["id"], block_id=block_id)
                        done += 1
                    else:
                        done += conn.execute("DELETE FROM connections WHERE channel_id = ? AND block_id = ?",
                                             (target["id"], block_id)).rowcount
                if done:
                    self._touch(conn, target["id"])
        return {"action": action, "done": done}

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
