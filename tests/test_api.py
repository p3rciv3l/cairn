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


ARTICLE = (
    "<html><head><title>On Stones</title></head><body><nav>Home · Archive · About</nav><article>"
    "<h1>On Stones</h1>"
    + "".join(f"<p>Paragraph {n}: walkers stack stones along the ridge so the next person finds the path "
              f"through fog, and each cairn is added to by whoever passes, a shared and patient marker.</p>"
              for n in range(6))
    + "<p>A final word about <a href='https://example.org/moss'>moss</a>.</p></article>"
    "<footer>Copyright nobody</footer><script>alert(1)</script></body></html>"
)


def fake_page(markup):
    return lambda url, http, new_tmp: web.Fetched(
        "page", url=url, mime="text/html", page=web.parse_page(markup, url), markup=markup)


def test_reader_text_is_saved_searchable_and_safe(client, monkeypatch):
    client.post("/api/channels", json={"title": "Reading"})
    monkeypatch.setattr(web, "embed_for", lambda url, http: None)
    monkeypatch.setattr(web, "fetch", fake_page(ARTICLE))
    link = client.post("/api/blocks", json={"channel": "reading", "url": "https://example.com/stones"}).json()
    assert link["has_reader"] is True

    block = client.get(f"/api/blocks/{link['id']}").json()
    reader = block["reader"]
    assert reader["words"] > 80 and "walkers stack stones" in reader["html"]
    assert 'href="https://example.org/moss"' in reader["html"]
    assert "alert" not in reader["html"] and "<script" not in reader["html"] and "Copyright" not in reader["html"]
    # the article's words are searchable, not only its title
    assert client.get("/api/search", params={"q": "patient marker"}).json()["total"] == 1

    # deleting the block takes its reader text with it
    client.delete(f"/api/blocks/{link['id']}")
    assert client.get("/api/search", params={"q": "patient marker"}).json()["total"] == 0


def test_reader_fetched_later_and_its_failures(client, monkeypatch):
    client.post("/api/channels", json={"title": "Reading"})
    monkeypatch.setattr(web, "embed_for", lambda url, http: None)
    monkeypatch.setattr(web, "download_image", lambda url, http, new_tmp: None)
    # a page with no article in it: saved as a link, no reader
    monkeypatch.setattr(web, "fetch", fake_page("<html><head><title>Shop</title></head><body>Buy now</body></html>"))
    link = client.post("/api/blocks", json={"channel": "reading", "url": "https://example.com/shop"}).json()
    assert "has_reader" not in link
    assert client.get(f"/api/blocks/{link['id']}").json()["reader"] is None

    # asking again after the page changed picks the text up
    monkeypatch.setattr(web, "fetch", fake_page(ARTICLE))
    again = client.post(f"/api/blocks/{link['id']}/reader").json()
    assert again["reader"]["words"] > 80 and again["reader_error"] == ""

    # an unreachable page keeps the old link and says why
    monkeypatch.setattr(web, "fetch", lambda url, http, new_tmp: web.Fetched("error", url=url, error="offline"))
    failed = client.post(f"/api/blocks/{link['id']}/reader").json()
    assert failed["reader"] is None and "offline" in failed["reader_error"]

    note = client.post("/api/blocks", json={"channel": "reading", "text": "just a note"}).json()
    assert client.post(f"/api/blocks/{note['id']}/reader").status_code == 400
    assert client.post("/api/blocks/9999/reader").status_code == 404


def test_extract_article_needs_real_text():
    assert web.extract_article("", "https://e.com") == ""
    assert web.extract_article("<html><body><p>Too short.</p></body></html>", "https://e.com") == ""
    assert "walkers stack stones" in web.extract_article(ARTICLE, "https://e.com")


def test_reader_splits_br_separated_paragraphs():
    paras = [f"Paragraph {n} has plenty of its own words, so that the essay is long enough to count as "
             f"a real article worth reading, and number {n} differs from the others. " * 3 for n in range(4)]
    old_style = f"<html><body><table><tr><td><font>{'<br /><br />'.join(paras)}</font></td></tr></table></body></html>"
    text = web.extract_article(old_style, "https://e.com/essay")
    assert text.count("\n\n") >= 3


def test_table_orders(client):
    client.post("/api/channels", json={"title": "Table"})
    client.post("/api/channels", json={"title": "Elsewhere"})
    made = {}
    for name in ("banana", "apple", "cherry"):
        made[name] = client.post("/api/blocks", json={"channel": "table", "text": name, "title": name}).json()
    # cherry is also in another channel
    client.post("/api/connections", json={"channel": "elsewhere", "block_id": made["cherry"]["id"]})
    client.post("/api/connections", json={"channel": "table", "child": "elsewhere"})

    def titles(**params):
        items = client.get("/api/channels/table/contents", params=params).json()["items"]
        return [i["title"] for i in items]

    assert titles() == ["Elsewhere", "cherry", "apple", "banana"], "hand-arranged order by default"
    assert titles(order="title") == ["apple", "banana", "cherry", "Elsewhere"]
    assert titles(order="oldest")[0] == "banana" and titles(order="newest")[0] == "Elsewhere"
    assert titles(order="connections")[0] == "cherry"
    items = client.get("/api/channels/table/contents").json()["items"]
    assert {i["title"]: i["connections_count"] for i in items} == {"Elsewhere": 1, "cherry": 2, "apple": 1, "banana": 1}

    # random is a stable shuffle for a given seed, so paging doesn't repeat or skip
    first = titles(order="random", seed=7)
    assert sorted(first) == sorted(titles()) and first == titles(order="random", seed=7)
    paged = titles(order="random", seed=7, limit=2) + titles(order="random", seed=7, limit=2, offset=2)
    assert paged == first
    assert client.get("/api/channels/table/contents", params={"order": "nope"}).status_code == 400


def test_search_syntax_and_filters(client):
    for title in ("Walks", "Desk"):
        client.post("/api/channels", json={"title": title})
    a = client.post("/api/blocks", json={"channel": "walks", "text": "granite cairn on the north ridge"}).json()
    b = client.post("/api/blocks", json={"channel": "walks", "text": "limestone cairn by the river"}).json()
    c = client.post("/api/blocks", json={"channel": "desk", "text": "granite worktop, north light"}).json()

    def ids(q, **params):
        return [i["id"] for i in client.get("/api/search", params={"q": q, **params}).json()["items"]]

    assert set(ids("granite")) == {a["id"], c["id"]}
    assert ids('"north ridge"') == [a["id"]], "phrases match exactly"
    assert set(ids("cairn -limestone")) == {a["id"]}, "-word excludes"
    assert set(ids("limestone OR worktop")) == {b["id"], c["id"]}
    assert set(ids("granite in:walks")) == {a["id"]}
    assert set(ids("granite", channel="desk")) == {c["id"]}
    assert ids("granite kind:image") == []
    assert ids("granite", sort="oldest") == [a["id"], c["id"]]
    found = client.get("/api/search", params={"q": "ridge"}).json()
    assert "\x02ridge\x03" in found["items"][0]["snippet"]
    assert client.get("/api/search", params={"q": "x in:nowhere"}).json()["filters"]["channel_missing"]
    assert client.get("/api/search", params={"q": '"unclosed OR -'}).status_code == 200


def test_tags_are_gone(client):
    block = client.post("/api/blocks", json={"text": "a note"}).json()
    assert "tags" not in block
    assert client.get("/api/tags").status_code in (404, 405)
    assert client.put(f"/api/blocks/{block['id']}/tags", json={"tags": ["x"]}).status_code in (404, 405)
    assert client.post("/api/bulk", json={"action": "tag", "block_ids": [block["id"]]}).status_code == 400


def test_pins_folders_and_random(client):
    client.post("/api/channels", json={"title": "Pile"})
    made = [client.post("/api/blocks", json={"channel": "pile", "text": f"n{i}"}).json() for i in range(4)]
    assert client.post("/api/channels/pile/pin", json={"block_id": made[0]["id"]}).status_code == 200
    items = client.get("/api/channels/pile/contents").json()["items"]
    assert [i["content"] for i in items] == ["n0", "n3", "n2", "n1"] and items[0]["pinned"]
    assert client.get("/api/channels/pile/contents", params={"order": "oldest"}).json()["items"][0]["content"] == "n0"
    client.post("/api/channels/pile/pin", json={"block_id": made[0]["id"], "pinned": False})
    assert client.get("/api/channels/pile/contents").json()["items"][0]["content"] == "n3"
    assert client.post("/api/channels/pile/pin", json={"block_id": 999}).status_code == 404

    client.post("/api/channels", json={"title": "Other"})
    client.patch("/api/channels/pile", json={"pinned": True})
    assert [c["slug"] for c in client.get("/api/channels").json()][0] == "pile"

    folder = client.post("/api/folders", json={"name": "  Studio  "}).json()
    assert folder["name"] == "Studio" and folder["count"] == 0
    moved = client.patch("/api/channels/other", json={"folder_id": folder["id"]}).json()
    assert moved["folder_id"] == folder["id"]
    assert client.get("/api/folders").json()[0]["count"] == 1
    assert client.patch("/api/folders/%d" % folder["id"], json={"name": "Shop"}).json()["name"] == "Shop"
    assert client.patch("/api/channels/other", json={"folder_id": None}).json()["folder_id"] is None
    client.patch("/api/channels/other", json={"folder_id": folder["id"]})
    client.delete("/api/folders/%d" % folder["id"])
    assert client.get("/api/channels/other").json()["folder_id"] is None, "channels outlive their folder"
    assert client.patch("/api/channels/other", json={"folder_id": 12345}).status_code == 404

    assert client.get("/api/random").json()["id"] in {b["id"] for b in made}
    shuffled = [i["id"] for i in client.get("/api/blocks", params={"order": "random", "seed": 5}).json()["items"]]
    assert sorted(shuffled) == sorted(b["id"] for b in made)


def test_bulk_actions(client):
    for title in ("From", "To"):
        client.post("/api/channels", json={"title": title})
    ids = [client.post("/api/blocks", json={"channel": "from", "text": f"b{i}"}).json()["id"] for i in range(3)]
    assert client.post("/api/bulk", json={"action": "connect", "block_ids": ids + [999], "channel": "to"}).json()["done"] == 3
    assert client.get("/api/channels/to").json()["count"] == 3
    assert client.post("/api/bulk", json={"action": "pin", "block_ids": ids[:1], "channel": "to"}).json()["done"] == 1
    assert client.post("/api/bulk", json={"action": "disconnect", "block_ids": ids[:2], "channel": "from"}).json()["done"] == 2
    assert client.get("/api/channels/from").json()["count"] == 1
    assert client.post("/api/bulk", json={"action": "delete", "block_ids": ids[1:]}).json()["done"] == 2
    assert client.get("/api/channels/to").json()["count"] == 1
    assert client.post("/api/bulk", json={"action": "explode", "block_ids": ids}).status_code == 400
    assert client.post("/api/bulk", json={"action": "connect", "block_ids": ids}).status_code == 400
    assert client.post("/api/bulk", json={"action": "delete", "block_ids": []}).status_code == 400


def test_old_library_gains_new_columns(tmp_path):
    import sqlite3
    path = tmp_path / "old" / "cairn.db"
    path.parent.mkdir()
    old = sqlite3.connect(path)
    old.executescript("CREATE TABLE channels (id INTEGER PRIMARY KEY, slug TEXT NOT NULL UNIQUE, title TEXT NOT NULL, "
                      "description TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);"
                      "INSERT INTO channels VALUES (1, 'kept', 'Kept', '', '2020-01-01T00:00:00Z', '2020-01-01T00:00:00Z');")
    old.close()
    lib = Library(tmp_path / "old")
    channel = lib.get_channel("kept")
    assert channel["title"] == "Kept" and channel["pinned"] is False and channel["folder_id"] is None


def test_discover_passes_no_images_on(client, monkeypatch):
    import httpx
    from cairn import discover

    seen = {}

    def answer(request):
        seen["url"] = str(request.url)
        return httpx.Response(200, json={"total_pages": 3, "blocks": [
            {"id": 1, "class": "Image", "title": "stones.jpg", "user": {"full_name": "Ann"},
             "image": {"thumb": {"url": "https://images.are.na/x"}},
             "source": {"url": "https://example.org/stones.jpg"}},
            {"id": 2, "class": "Image", "title": "upload", "source": {"url": "https://arena-images-temp.s3.amazonaws.com/a.jpg"}},
            {"id": 3, "class": "Text", "title": "", "content": "a   note\nabout cairns"},
        ], "channels": [{"id": 9, "title": "Piles", "slug": "piles", "owner_slug": "ann", "length": 4,
                         "user": {"full_name": "Ann", "avatar": "https://static.avatars.are.na/a.png"}}]})

    real = httpx.Client
    monkeypatch.setattr(discover, "_client", lambda: real(transport=httpx.MockTransport(answer)))
    found = client.get("/api/discover", params={"q": "  cairn  piles "}).json()
    assert "q=cairn+piles" in seen["url"] and found["pages"] == 3
    assert "are.na/x" not in str(found) and "avatars" not in str(found), "no Are.na images are passed on"
    first, upload, note = found["blocks"]
    assert first["source_url"] == "https://example.org/stones.jpg" and first["by"] == "Ann"
    assert upload["source_url"] == "" and upload["arena_url"] == "https://www.are.na/block/2"
    assert note["text"] == "a note about cairns"
    assert found["channels"][0]["arena_url"] == "https://www.are.na/ann/piles"
    assert client.get("/api/discover", params={"q": ""}).json()["blocks"] == []

    monkeypatch.setattr(discover, "_client", lambda: real(transport=httpx.MockTransport(lambda r: httpx.Response(403))))
    assert client.get("/api/discover", params={"q": "x"}).status_code == 502


def test_save_without_fetching(client, monkeypatch):
    def refuse(*args, **kwargs):
        raise AssertionError("the page must not be requested")

    monkeypatch.setattr(web, "fetch", refuse)
    monkeypatch.setattr(web, "embed_for", lambda url, http: None)
    client.post("/api/channels", json={"title": "Found"})
    saved = client.post("/api/blocks", json={"channel": "found", "url": "https://www.are.na/block/2",
                                             "title": "upload", "fetch": False}).json()
    assert saved["kind"] == "link" and saved["title"] == "upload" and not saved["thumb_url"]


def test_media_details_and_conversion(client, lib, tmp_path):
    import shutil
    import subprocess
    import time
    if not shutil.which("ffmpeg"):
        pytest.skip("needs ffmpeg")
    clip = tmp_path / "clip.avi"
    subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "testsrc=duration=2:size=320x240:rate=10",
                    "-f", "lavfi", "-i", "sine=duration=2", "-shortest", "-c:v", "mpeg4", str(clip)], check=True)
    made = upload(client, clip.read_bytes(), "clip.avi", "video/x-msvideo").json()
    assert made["kind"] == "media" and made["width"] == 320 and abs(made["meta"]["duration"] - 2) < 0.3
    assert made["meta"]["converting"] is True and made["thumb_url"]
    for thread in getattr(lib, "converting", []):
        thread.join(120)
    ready = client.get(f"/api/blocks/{made['id']}").json()
    assert ready["display_url"].endswith(".mp4") and "converting" not in ready["meta"]
    playable = client.get(ready["display_url"], headers={"Range": "bytes=0-99"})
    assert playable.status_code == 206 and len(playable.content) == 100, "videos can be seeked"

    song = tmp_path / "tone.m4a"
    subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "sine=duration=3", "-c:a", "aac", str(song)], check=True)
    audio = upload(client, song.read_bytes(), "tone.m4a", "audio/mp4").json()
    assert audio["kind"] == "media" and abs(audio["meta"]["duration"] - 3) < 0.3 and "converting" not in audio["meta"]
    client.delete(f"/api/blocks/{made['id']}")
    assert not any(p.endswith(".mp4") for p in stored_files(lib)), "the converted copy goes with its block"


def test_animated_gif_is_marked(client):
    frames = [Image.new("RGB", (60, 40), c) for c in ((255, 0, 0), (0, 0, 255))]
    buf = io.BytesIO()
    frames[0].save(buf, "GIF", save_all=True, append_images=frames[1:], duration=100, loop=0)
    gif = upload(client, buf.getvalue(), "blink.gif", "image/gif").json()
    assert gif["kind"] == "image" and gif["meta"]["animated"] is True
    still = upload(client, png(), "still.png", "image/png").json()
    assert "animated" not in still["meta"]


def test_srcset_and_medium_copy_made_on_demand(client, lib):
    client.post("/api/channels", json={"title": "Sharp"})
    big = upload(client, png(size=(2000, 1500)), "big.png", "image/png", "sharp").json()
    small = upload(client, png(size=(500, 400)), "small.png", "image/png", "sharp").json()
    assert small["srcset"] == ""
    parts = [p.split() for p in big["srcset"].split(", ")]
    assert [w for _, w in parts] == ["640w", "1280w"]
    medium = parts[1][0]
    assert medium.startswith("/files/m/")
    (lib.store.root / medium[len("/files/"):]).unlink(missing_ok=True)  # made on upload in the background; check on-demand too
    r = client.get(medium)
    assert r.status_code == 200 and r.headers["content-type"] == "image/webp"
    assert client.get("/files/m/ab/../../cairn.db").status_code == 404
    assert client.get("/files/m/zz/notastem.webp").status_code == 404


def test_feed_groups_connections_by_channel(client):
    client.post("/api/channels", json={"title": "One"})
    client.post("/api/channels", json={"title": "Two"})
    for i in range(3):
        upload(client, png(color=(i * 40, 10, 10)), f"a{i}.png", "image/png", "one")
    client.post("/api/blocks", json={"channel": "two", "text": "a note"})
    feed = client.get("/api/feed").json()
    assert feed["total"] == 2
    latest, earlier = feed["stories"]
    assert (latest["channel"]["slug"], latest["count"], latest["noun"]) == ("two", 1, "text")
    assert (earlier["channel"]["slug"], earlier["count"], earlier["noun"], len(earlier["items"])) == ("one", 3, "images", 3)
