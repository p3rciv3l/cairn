from __future__ import annotations

import re
import sqlite3
import unicodedata
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Iterator

SCHEMA = """
CREATE TABLE IF NOT EXISTS channels (
    id          INTEGER PRIMARY KEY,
    slug        TEXT NOT NULL UNIQUE,
    title       TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    created_at  TEXT NOT NULL,
    updated_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS blocks (
    id          INTEGER PRIMARY KEY,
    kind        TEXT NOT NULL CHECK (kind IN ('image', 'text', 'link', 'media', 'attachment')),
    title       TEXT NOT NULL DEFAULT '',
    description TEXT NOT NULL DEFAULT '',
    content     TEXT NOT NULL DEFAULT '',   -- markdown, for text blocks
    source_url  TEXT NOT NULL DEFAULT '',
    file        TEXT NOT NULL DEFAULT '',   -- original, relative to the files dir
    thumb       TEXT NOT NULL DEFAULT '',   -- grid thumbnail
    display     TEXT NOT NULL DEFAULT '',   -- large preview when the original is not shown directly
    filename    TEXT NOT NULL DEFAULT '',
    mime        TEXT NOT NULL DEFAULT '',
    size        INTEGER NOT NULL DEFAULT 0,
    width       INTEGER,
    height      INTEGER,
    meta        TEXT NOT NULL DEFAULT '{}', -- json: site, author, excerpt, embed_src, ...
    created_at  TEXT NOT NULL,
    updated_at  TEXT NOT NULL
);

-- A connection places a block, or another channel, inside a channel.
CREATE TABLE IF NOT EXISTS connections (
    id          INTEGER PRIMARY KEY,
    channel_id  INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
    block_id    INTEGER REFERENCES blocks(id) ON DELETE CASCADE,
    child_id    INTEGER REFERENCES channels(id) ON DELETE CASCADE,
    position    INTEGER NOT NULL,
    created_at  TEXT NOT NULL,
    CHECK ((block_id IS NULL) <> (child_id IS NULL)),
    CHECK (child_id IS NULL OR child_id <> channel_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS connections_block ON connections(channel_id, block_id) WHERE block_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS connections_child ON connections(channel_id, child_id) WHERE child_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS connections_position ON connections(channel_id, position);
CREATE INDEX IF NOT EXISTS connections_by_block ON connections(block_id);
CREATE INDEX IF NOT EXISTS connections_by_child ON connections(child_id);
CREATE INDEX IF NOT EXISTS blocks_created ON blocks(created_at);

-- What came from an outside service, so re-running an import adds only what's new.
CREATE TABLE IF NOT EXISTS imports (
    source      TEXT NOT NULL,
    kind        TEXT NOT NULL CHECK (kind IN ('channel', 'block')),
    remote_id   TEXT NOT NULL,
    local_id    INTEGER NOT NULL,
    PRIMARY KEY (source, kind, remote_id)
);

-- Readable article text pulled out of a link's page (markdown), for Reader mode and search.
CREATE TABLE IF NOT EXISTS readers (
    block_id    INTEGER PRIMARY KEY REFERENCES blocks(id) ON DELETE CASCADE,
    markdown    TEXT NOT NULL DEFAULT '',
    words       INTEGER NOT NULL DEFAULT 0,
    error       TEXT NOT NULL DEFAULT '',
    fetched_at  TEXT NOT NULL
);

-- Folders group channels on the home page. A channel is in at most one folder.
CREATE TABLE IF NOT EXISTS folders (
    id          INTEGER PRIMARY KEY,
    name        TEXT NOT NULL,
    position    INTEGER NOT NULL DEFAULT 0,
    created_at  TEXT NOT NULL
);

-- rowid = block id * 2 for blocks, channel id * 2 + 1 for channels
CREATE VIRTUAL TABLE IF NOT EXISTS search USING fts5(
    title, body, tokenize = "unicode61 remove_diacritics 2"
);
"""


# Columns added after the first release: (table, column, definition). Added in place on open.
COLUMNS = [
    ("channels", "folder_id", "INTEGER REFERENCES folders(id) ON DELETE SET NULL"),
    ("channels", "pinned_at", "TEXT NOT NULL DEFAULT ''"),
    ("connections", "pinned_at", "TEXT NOT NULL DEFAULT ''"),
]


def migrate(conn: sqlite3.Connection) -> None:
    for table, column, definition in COLUMNS:
        have = {r[1] for r in conn.execute(f"PRAGMA table_info({table})")}
        if column not in have:
            conn.execute(f"ALTER TABLE {table} ADD COLUMN {column} {definition}")
    conn.commit()


def now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def slugify(title: str) -> str:
    text = unicodedata.normalize("NFKD", title).encode("ascii", "ignore").decode()
    text = re.sub(r"[^a-zA-Z0-9]+", "-", text).strip("-").lower()
    return text[:80].strip("-") or "channel"


def unique_slug(conn: sqlite3.Connection, title: str, exclude_id: int | None = None) -> str:
    base = slugify(title)
    slug, n = base, 2
    while True:
        row = conn.execute("SELECT id FROM channels WHERE slug = ?", (slug,)).fetchone()
        if row is None or row["id"] == exclude_id:
            return slug
        slug = f"{base}-{n}"
        n += 1


class Database:
    def __init__(self, path: Path):
        self.path = path
        path.parent.mkdir(parents=True, exist_ok=True)
        conn = sqlite3.connect(path)
        try:
            conn.execute("PRAGMA journal_mode = WAL")
            conn.executescript(SCHEMA)
            migrate(conn)
        finally:
            conn.close()

    @contextmanager
    def connect(self) -> Iterator[sqlite3.Connection]:
        """One short-lived connection per unit of work; commits on success."""
        conn = sqlite3.connect(self.path, timeout=15)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA foreign_keys = ON")
        try:
            yield conn
            conn.commit()
        except BaseException:
            conn.rollback()
            raise
        finally:
            conn.close()
