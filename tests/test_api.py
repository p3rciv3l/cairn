"""End-to-end tests through the HTTP API. Nothing here touches the network."""

from __future__ import annotations

import io
import json
import zipfile

import pytest
from fastapi.testclient import TestClient
from PIL import Image

from cairn import web
from cairn.library import Library
from cairn.server import create_app


@pytest.fixture
def lib(tmp_path):
    return Library(tmp_path / "home")


@pytest.fixture
def client(lib):
    return TestClient(create_app(lib))


def png(color=(200, 60, 40), size=(900, 600)) -> bytes:
    buf = io.BytesIO()
    Image.new("RGB", size, color).save(buf, "PNG")
    return buf.getvalue()


def upload(client, data: bytes, filename: str, mime: str, channel: str | None = None):
    params = {"filename": filename}
    if channel:
        params["channel"] = channel
    return client.post("/api/upload", params=params, content=data, headers={"content-type": mime})


def stored_files(lib) -> list[str]:
    return sorted(str(p.relative_to(lib.store.root)) for p in lib.store.root.rglob("*") if p.is_file())


def test_channel_lifecycle(client):
    a = client.post("/api/channels", json={"title": "Field Notes", "description": "things *seen*"}).json()
    assert a["slug"] == "field-notes" and a["count"] == 0
    assert "<em>seen</em>" in a["description_html"]
    b = client.post("/api/channels", json={"title": "Field Notes"}).json()
    assert b["slug"] == "field-notes-2"

    renamed = client.patch("/api/channels/field-notes", json={"title": "Fieldwork"}).json()
    assert renamed["slug"] == "fieldwork"
    assert client.get("/api/channels/field-notes").status_code == 404
    assert client.post("/api/channels", json={"title": "   "}).status_code == 400

    titles = [c["title"] for c in client.get("/api/channels", params={"sort": "title"}).json()]
    assert titles == ["Field Notes", "Fieldwork"]
    assert client.delete("/api/channels/fieldwork").status_code == 200
    assert len(client.get("/api/channels").json()) == 1


def test_text_block_markdown_is_safe(client):
    client.post("/api/channels", json={"title": "Notes"})
    block = client.post("/api/blocks", json={
        "channel": "notes",
        "text": "# Hello\n\n<script>alert(1)</script> [x](javascript:alert(1)) and https://example.com",
    }).json()
    assert block["kind"] == "text" and block["connection_id"]
    assert "<h1>Hello</h1>" in block["html"]
    assert "<script>" not in block["html"] and "&lt;script&gt;" in block["html"]
    assert 'href="javascript:' not in block["html"]
    assert 'href="https://example.com"' in block["html"]
    assert client.post("/api/blocks", json={"channel": "notes", "text": "  "}).status_code == 400
    assert client.post("/api/blocks", json={"channel": "nope", "text": "hi"}).status_code == 404


def test_image_upload_thumbnail_and_dedupe(client, lib):
    client.post("/api/channels", json={"title": "Pictures"})
    first = upload(client, png(), "red.png", "image/png", "pictures").json()
    assert first["kind"] == "image" and (first["width"], first["height"]) == (900, 600)
    assert first["mime"] == "image/png" and first["filename"] == "red.png"

    thumb = client.get(first["thumb_url"])
    assert thumb.status_code == 200 and thumb.headers["content-type"] == "image/webp"
    assert max(Image.open(io.BytesIO(thumb.content)).size) == 640
    assert client.get(first["file_url"]).content == png()

    second = upload(client, png(), "copy.png", "image/png").json()
    assert second["file"] == first["file"], "identical bytes are stored once"
    client.delete(f"/api/blocks/{first['id']}")
    assert client.get(second["file_url"]).status_code == 200, "still referenced by the other block"
    client.delete(f"/api/blocks/{second['id']}")
    assert stored_files(lib) == []


def test_huge_image_gets_display_copy(client):
    block = upload(client, png(size=(4000, 1000)), "wide.png", "image/png").json()
    assert block["display_url"] and block["width"] == 4000
    shown = Image.open(io.BytesIO(client.get(block["display_url"]).content))
    assert shown.size == (2400, 600)


def test_wrongly_labelled_upload_is_not_an_image(client):
    block = upload(client, b"just some bytes", "notes.bin", "image/png").json()
    assert block["kind"] == "attachment" and block["thumb_url"] == ""


def test_attachments_and_inert_serving(client):
    doc = upload(client, b"col_a,col_b\n1,2\n", "table.csv", "text/csv").json()
    assert doc["kind"] == "attachment" and doc["size"] == 16
    served = client.get(doc["file_url"])
    assert "attachment" in served.headers["content-disposition"]
    assert served.headers["x-content-type-options"] == "nosniff"

    svg = upload(client, b'<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
                 "pic.svg", "image/svg+xml").json()
    assert svg["kind"] == "image" and svg["thumb_url"] == svg["file_url"]
    assert client.get(svg["file_url"]).headers["content-security-policy"].startswith("sandbox")

    page = upload(client, b"<script>alert(1)</script>", "page.html", "text/html").json()
    served = client.get(page["file_url"])
    assert "attachment" in served.headers["content-disposition"]
    assert served.headers["content-security-policy"].startswith("sandbox")

    assert upload(client, b"", "empty.txt", "text/plain").status_code == 400
    # the database sits one level above the files dir and must never be reachable
    assert client.get("/files/%2e%2e/cairn.db").status_code == 404
    assert client.get("/files/o/%2e%2e/%2e%2e/cairn.db").status_code == 404
    assert client.get("/files/tmp/anything").status_code == 404


def test_connections_between_blocks_and_channels(client):
    for title in ("One", "Two"):
        client.post("/api/channels", json={"title": title})
    block = client.post("/api/blocks", json={"channel": "one", "text": "shared"}).json()

    client.post("/api/connections", json={"channel": "two", "block_id": block["id"]})
    again = client.post("/api/connections", json={"channel": "two", "block_id": block["id"]})
    assert again.status_code == 200, "connecting twice is a no-op"
    detail = client.get(f"/api/blocks/{block['id']}").json()
    assert sorted(c["slug"] for c in detail["connections"]) == ["one", "two"]
    assert client.get("/api/channels/two").json()["count"] == 1

    client.post("/api/connections", json={"channel": "one", "child": "two"})
    assert client.post("/api/connections", json={"channel": "one", "child": "one"}).status_code == 400
    contents = client.get("/api/channels/one/contents").json()
    assert [(i["type"], i.get("slug") or i["kind"]) for i in contents["items"]] == [("channel", "two"), ("block", "text")]
    assert [p["slug"] for p in client.get("/api/channels/two").json()["parents"]] == ["one"]

    client.delete("/api/connections", params={"channel": "one", "block_id": block["id"]})
    client.delete("/api/connections", params={"channel": "one", "child": "two"})
    assert client.get("/api/channels/one").json()["count"] == 0
    assert client.get(f"/api/blocks/{block['id']}").json()["connections"][0]["slug"] == "two"
    assert client.get("/api/blocks", params={"unconnected": True}).json()["total"] == 0
    client.delete("/api/connections", params={"channel": "two", "block_id": block["id"]})
    assert client.get("/api/blocks", params={"unconnected": True}).json()["total"] == 1


def test_order_paging_and_reorder(client):
    client.post("/api/channels", json={"title": "Stack"})
    made = [client.post("/api/blocks", json={"channel": "stack", "text": f"note {n}"}).json() for n in range(5)]

    def order(**params):
        items = client.get("/api/channels/stack/contents", params=params).json()["items"]
        return [i["content"] for i in items]

    assert order() == ["note 4", "note 3", "note 2", "note 1", "note 0"], "newest first"
    assert order(sort="asc")[0] == "note 0"
    assert order(limit=2, offset=2) == ["note 2", "note 1"]

    # drag "note 0" to sit before "note 3"
    r = client.post("/api/channels/stack/reorder",
                    json={"connection_id": made[0]["connection_id"], "before": made[3]["connection_id"]})
    assert r.status_code == 200
    assert order() == ["note 4", "note 0", "note 3", "note 2", "note 1"]
    # drag "note 4" to the very end
    client.post("/api/channels/stack/reorder", json={"connection_id": made[4]["connection_id"], "before": None})
    assert order() == ["note 0", "note 3", "note 2", "note 1", "note 4"]
    # drop "note 0" right after "note 2" (used when the neighbour below isn't loaded yet)
    client.post("/api/channels/stack/reorder",
                json={"connection_id": made[0]["connection_id"], "after": made[2]["connection_id"]})
    assert order() == ["note 3", "note 2", "note 0", "note 1", "note 4"]
    # a new block still lands on top
    client.post("/api/blocks", json={"channel": "stack", "text": "note 5"})
    assert order()[0] == "note 5"


def test_deleting_a_channel_keeps_or_removes_its_blocks(client):
    for title in ("Keep", "Purge", "Other"):
        client.post("/api/channels", json={"title": title})
    client.post("/api/blocks", json={"channel": "keep", "text": "survivor"})
    client.delete("/api/channels/keep")
    assert client.get("/api/blocks").json()["total"] == 1, "blocks outlive their channel by default"

    only_here = client.post("/api/blocks", json={"channel": "purge", "text": "only here"}).json()
    shared = client.post("/api/blocks", json={"channel": "purge", "text": "shared"}).json()
    client.post("/api/connections", json={"channel": "other", "block_id": shared["id"]})
    result = client.delete("/api/channels/purge", params={"orphans": "delete"}).json()
    assert result["blocks_deleted"] == 1
    assert client.get(f"/api/blocks/{only_here['id']}").status_code == 404
    assert client.get(f"/api/blocks/{shared['id']}").status_code == 200


def test_edit_and_search(client):
    client.post("/api/channels", json={"title": "Typography", "description": "letterforms"})
    block = client.post("/api/blocks", json={"channel": "typography", "text": "Garamond italics are lovely"}).json()
    other = upload(client, png(), "specimen-sheet.png", "image/png", "typography").json()

    def found(q):
        result = client.get("/api/search", params={"q": q}).json()
        return [c["slug"] for c in result["channels"]], [b["id"] for b in result["items"]]

    assert found("garam") == ([], [block["id"]]), "prefix match on content"
    assert found("specimen") == ([], [other["id"]]), "filenames are searchable"
    assert found("typo")[0] == ["typography"]
    assert found("letterforms")[0] == ["typography"]
    assert found('"') == ([], []) and found("") == ([], [])

    edited = client.patch(f"/api/blocks/{block['id']}",
                          json={"title": "On Jenson", "content": "Venetian oldstyle", "description": "a *note*"}).json()
    assert edited["title"] == "On Jenson" and "<em>note</em>" in edited["description_html"]
    assert found("garamond") == ([], []) and found("venetian jenson") == ([], [block["id"]])
    assert client.patch(f"/api/blocks/{block['id']}", json={"content": " "}).status_code == 400

    client.delete(f"/api/blocks/{block['id']}")
    assert found("venetian") == ([], [])
    assert client.get("/api/channels/typography").json()["count"] == 1


def test_saving_urls(client, lib, monkeypatch):
    client.post("/api/channels", json={"title": "Reading"})
    picture = png((20, 90, 160), (1200, 630))

    def fake_image(url, http, new_tmp):
        tmp = new_tmp()
        tmp.write_bytes(picture)
        return tmp, "image/png"

    monkeypatch.setattr(web, "download_image", fake_image)
    monkeypatch.setattr(web, "embed_for", lambda url, http: None)

    # an ordinary page
    monkeypatch.setattr(web, "fetch", lambda url, http, new_tmp: web.Fetched(
        "page", url=url, mime="text/html", page=web.parse_page(
            '<html><head><title>Plain title</title><meta property="og:title" content="A Better Title">'
            '<meta property="og:image" content="/cover.png"><meta name="description" content="What it says.">'
            '<meta property="og:site_name" content="Example Press"></head></html>', url)))
    link = client.post("/api/blocks", json={"channel": "reading", "url": "https://example.com/essay"}).json()
    assert link["kind"] == "link" and link["title"] == "A Better Title" and link["host"] == "example.com"
    assert link["meta"] == {"site": "Example Press", "excerpt": "What it says."}
    assert link["thumb_url"] and link["display_url"] and link["width"] == 1200
    assert client.get("/api/search", params={"q": "press"}).json()["total"] == 1

    # a direct file
    def fake_file(url, http, new_tmp):
        tmp = new_tmp()
        tmp.write_bytes(picture)
        return web.Fetched("file", url=url, mime="image/png", tmp=tmp, filename="chart.png")

    monkeypatch.setattr(web, "fetch", fake_file)
    image = client.post("/api/blocks", json={"channel": "reading", "url": "https://example.com/chart.png"}).json()
    assert image["kind"] == "image" and image["source_url"] == "https://example.com/chart.png"
    assert not list((lib.store.root / "tmp").iterdir()), "temp files are cleaned up"

    # a media host
    monkeypatch.setattr(web, "embed_for", lambda url, http: {
        "site": "YouTube", "title": "A film", "author": "Someone", "thumbnail": "https://img.example/t.jpg",
        "embed_src": "https://www.youtube-nocookie.com/embed/abcdefghijk"})
    media = client.post("/api/blocks", json={"channel": "reading", "url": "https://youtu.be/abcdefghijk"}).json()
    assert media["kind"] == "media" and media["meta"]["embed_src"].startswith("https://www.youtube-nocookie.com/")

    # the network is down: the link is kept anyway
    monkeypatch.setattr(web, "embed_for", lambda url, http: None)
    monkeypatch.setattr(web, "fetch", lambda url, http, new_tmp: web.Fetched("error", url=url, error="offline"))
    kept = client.post("/api/blocks", json={"channel": "reading", "url": "https://example.org/x", "title": "Mine"}).json()
    assert kept["kind"] == "link" and kept["title"] == "Mine" and kept["meta"]["fetch_error"] == "offline"

    assert client.post("/api/blocks", json={"channel": "reading", "url": "ftp://example.com"}).status_code == 400
    assert client.get("/api/channels/reading").json()["count"] == 4


def test_embed_sources_are_allow_listed():
    assert web.safe_embed_src("https://player.vimeo.com/video/1") != ""
    assert web.safe_embed_src("http://player.vimeo.com/video/1") == ""
    assert web.safe_embed_src("https://evil.example/embed") == ""
    assert web._iframe_src('<iframe width="1" src="https://w.soundcloud.com/player/?a=1&amp;b=2"></iframe>') \
        == "https://w.soundcloud.com/player/?a=1&b=2"
    assert web._iframe_src('<iframe src="https://evil.example/x"></iframe>') == ""


def test_export_zip(client):
    client.post("/api/channels", json={"title": "Bundle"})
    client.post("/api/blocks", json={"channel": "bundle", "text": "a note"})
    upload(client, png(), "red.png", "image/png", "bundle")
    r = client.get("/api/channels/bundle/export")
    assert r.status_code == 200 and r.headers["content-type"] == "application/zip"
    archive = zipfile.ZipFile(io.BytesIO(r.content))
    manifest = json.loads(archive.read("contents.json"))
    assert manifest["channel"]["title"] == "Bundle" and len(manifest["contents"]) == 2
    paths = {entry["path"] for entry in manifest["contents"]}
    assert paths <= set(archive.namelist())
    assert archive.read(next(p for p in paths if p.endswith("red.png"))) == png()


def test_only_its_own_pages_may_use_the_api(lib):
    client = TestClient(create_app(lib, allowed_hosts={"127.0.0.1:4747"}), base_url="http://127.0.0.1:4747")
    assert client.get("/api/channels").status_code == 200
    ok = client.post("/api/channels", json={"title": "Mine"}, headers={"origin": "http://127.0.0.1:4747"})
    assert ok.status_code == 200

    hostile = client.post("/api/channels", json={"title": "Theirs"}, headers={"origin": "https://evil.example"})
    assert hostile.status_code == 403
    neighbour = client.get("/api/channels", headers={"sec-fetch-site": "same-site"})
    assert neighbour.status_code == 403
    rebound = client.get("/api/channels", headers={"host": "evil.example"})
    assert rebound.status_code == 403
    assert len(client.get("/api/channels").json()) == 1


def test_frontend_and_unknown_api_routes(client):
    page = client.get("/c/anything")
    assert page.status_code == 200 and "text/html" in page.headers["content-type"]
    assert "script-src 'self'" in page.headers["content-security-policy"]
    assert client.get("/api/nope").status_code == 404
    assert client.get("/static/app.js").status_code == 200
