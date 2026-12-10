"""The importer against a fake API: nothing here touches the network."""

from __future__ import annotations

import io

import pytest
from PIL import Image

from cairn import importer, web
from cairn.importer import Importer, slug_of
from cairn.library import Library


def png(color) -> bytes:
    buf = io.BytesIO()
    Image.new("RGB", (300, 200), color).save(buf, "PNG")
    return buf.getvalue()


FILES = {
    "https://files.test/a.png": png((200, 50, 50)),
    "https://files.test/cover.png": png((50, 50, 200)),
    "https://files.test/paper.pdf": b"%PDF-1.4 not really a pdf",
}


def block(id, type, position, **extra):
    return {"id": id, "type": type, "title": extra.pop("title", None), "description": None,
            "created_at": "2020-01-02T03:04:05Z", "connection": {"position": position}, **extra}


SHARED = block(2, "Image", 2, title="Shared picture",
               image={"src": "https://files.test/a.png", "content_type": "image/png", "filename": "0af3.png"})

CHANNELS = {
    "first": {
        "info": {"id": 100, "title": "First", "description": {"markdown": "About *first*"}, "created_at": "2019-05-05T00:00:00Z"},
        "contents": [
            block(1, "Text", 1, content={"markdown": "An **old** note"}),
            SHARED,
            block(3, "Link", 3, title="A page", source={"url": "https://example.com/page"},
                  image={"src": "https://files.test/cover.png", "content_type": "image/png"},
                  description={"markdown": "why it matters"}),
            block(4, "Attachment", 4, title="A paper",
                  attachment={"url": "https://files.test/paper.pdf", "filename": "paper.pdf", "content_type": "application/pdf"}),
            block(5, "Embed", 5, title="A film", source={"url": "https://vimeo.com/123"},
                  image={"src": "https://files.test/cover.png", "content_type": "image/png"}),
            {"id": 200, "type": "Channel", "slug": "second", "title": "Second", "connection": {"position": 6}},
            block(6, "Image", 7, image={"src": "https://files.test/missing.png", "content_type": "image/png"}),
        ],
    },
    "second": {
        "info": {"id": 200, "title": "Second", "description": None, "created_at": "2021-01-01T00:00:00Z"},
        "contents": [SHARED, block(7, "Text", 2, content={"markdown": "Only in second"})],
    },
}


class FakeApi:
    def get(self, path, **params):
        return CHANNELS[path.rsplit("/", 1)[-1]]["info"]

    def pages(self, path, **params):
        assert params.get("sort") == "position_asc"
        yield from CHANNELS[path.split("/")[2]]["contents"]


@pytest.fixture
def lib(tmp_path, monkeypatch):
    library = Library(tmp_path / "home")

    def fake_download(http, url, lib):
        if url not in FILES:
            raise importer.ImportFailed("file download failed (HTTP 404)")
        tmp = lib.store.new_tmp()
        tmp.write_bytes(FILES[url])
        return tmp

    def fake_image(url, http, new_tmp):
        if url not in FILES:
            return None
        tmp = new_tmp()
        tmp.write_bytes(FILES[url])
        return tmp, "image/png"

    monkeypatch.setattr(importer, "download", fake_download)
    monkeypatch.setattr(type(library.store), "quicklook_thumb", lambda self, rel, mime: "")  # keep tests off Quick Look
    monkeypatch.setattr(web, "download_image", fake_image)
    monkeypatch.setattr(web, "embed_for", lambda url, http: {
        "site": "Vimeo", "title": "", "author": "", "thumbnail": "",
        "embed_src": "https://player.vimeo.com/video/123"} if "vimeo.com" in url else None)
    monkeypatch.setattr(web, "fetch", lambda *a, **k: pytest.fail("the importer must not re-fetch pages"))
    return library


def contents(lib, slug):
    return lib.channel_contents(slug, limit=200)["items"]


def test_import_maps_every_kind_and_keeps_order(lib):
    run = Importer(lib, FakeApi(), None, out=lambda line: None)
    slug = run.channel("first")
    channel = lib.get_channel(slug)
    assert channel["title"] == "First" and channel["description"] == "About *first*"
    assert channel["created_at"] == "2019-05-05T00:00:00Z"

    items = contents(lib, slug)
    assert [(i["kind"], i["title"]) for i in items] == [
        ("media", "A film"), ("attachment", "A paper"), ("link", "A page"), ("image", "Shared picture"), ("text", ""),
    ], "newest first, exactly as it was ordered"
    film, paper, page, picture, note = items
    assert film["meta"]["embed_src"] == "https://player.vimeo.com/video/123" and film["thumb_url"]
    assert paper["filename"] == "paper.pdf" and paper["mime"] == "application/pdf"
    assert page["source_url"] == "https://example.com/page" and page["thumb_url"] and page["description"] == "why it matters"
    assert picture["filename"] == "" and picture["mime"] == "image/png" and picture["width"] == 300
    assert note["content"] == "An **old** note" and note["created_at"] == "2020-01-02T03:04:05Z"
    assert run.totals == {"text": 1, "image": 1, "link": 1, "attachment": 1, "embed": 1,
                          "nested channel skipped": 1, "failed": 1}
    assert run.skipped_channels == ["second"]
    assert not list((lib.store.root / "tmp").iterdir())


def test_reimport_adds_nothing_and_shared_blocks_stay_shared(lib):
    Importer(lib, FakeApi(), None, out=lambda line: None).channel("first")
    before = lib.stats()

    again = Importer(lib, FakeApi(), None, out=lambda line: None)
    assert again.channel("first") == "first"
    assert lib.stats()["blocks"] == before["blocks"] and lib.stats()["channels"] == 1
    assert again.totals["already here"] == 5

    # the second channel holds a block the first already brought in: it is connected, not copied
    Importer(lib, FakeApi(), None, out=lambda line: None).channel("second")
    shared = next(i for i in contents(lib, "second") if i["title"] == "Shared picture")
    assert sorted(c["slug"] for c in lib.get_block(shared["id"])["connections"]) == ["first", "second"]
    assert lib.stats()["blocks"] == before["blocks"] + 1


def test_nested_channels_follow_when_asked(lib):
    run = Importer(lib, FakeApi(), None, nested=True, out=lambda line: None)
    run.channel("first")
    assert [c["slug"] for c in lib.list_channels(sort="title")] == ["first", "second"]
    kinds = [(i["type"], i.get("slug")) for i in contents(lib, "first")]
    assert ("channel", "second") in kinds
    assert lib.get_channel("second")["parents"][0]["slug"] == "first"
    assert len(contents(lib, "second")) == 2


def test_limit_and_rename(lib):
    run = Importer(lib, FakeApi(), None, limit=2, out=lambda line: None)
    slug = run.channel("first", into="Brought over")
    assert slug == "brought-over" and len(contents(lib, slug)) == 2


def test_slug_of():
    assert slug_of("my-channel") == "my-channel"
    assert slug_of("https://www.are.na/someone/my-channel") == "my-channel"
    assert slug_of("https://www.are.na/someone/my-channel/?view=grid") == "my-channel"
    assert slug_of("are.na/someone/my-channel") == "my-channel"
