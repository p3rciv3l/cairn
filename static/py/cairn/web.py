"""Fetching things from the web: page metadata, direct files, and media embeds."""

from __future__ import annotations

import html
import os
import re
from dataclasses import dataclass
from html.parser import HTMLParser
from pathlib import Path
from typing import Callable
from urllib.parse import unquote, urljoin, urlparse

import httpx

USER_AGENT = os.environ.get(
    "CAIRN_USER_AGENT",
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 "
    "(KHTML, like Gecko) Version/17.0 Safari/605.1.15",
)
MAX_HTML_BYTES = 2_000_000
MAX_IMAGE_BYTES = 60 * 1024 * 1024
MAX_FILE_BYTES = int(os.environ.get("CAIRN_MAX_DOWNLOAD_MB", "2048")) * 1024 * 1024

# iframes are only ever rendered for these hosts (mirrored in the page's CSP)
EMBED_HOSTS = {
    "www.youtube-nocookie.com",
    "player.vimeo.com",
    "w.soundcloud.com",
    "open.spotify.com",
}

_YOUTUBE = re.compile(
    r"(?:youtube\.com/(?:watch\?(?:[^#]*&)?v=|shorts/|embed/|live/)|youtu\.be/)([A-Za-z0-9_-]{11})"
)
_VIMEO = re.compile(r"vimeo\.com/(?:video/)?(\d+)")


def client() -> httpx.Client:
    return httpx.Client(
        headers={"User-Agent": USER_AGENT, "Accept-Language": "en"},
        timeout=httpx.Timeout(25.0, connect=10.0),
        follow_redirects=True,
        max_redirects=8,
    )


def host_of(url: str) -> str:
    try:
        return (urlparse(url).hostname or "").removeprefix("www.")
    except ValueError:
        return ""


def safe_embed_src(src: str) -> str:
    try:
        parsed = urlparse(src)
    except ValueError:
        return ""
    return src if parsed.scheme == "https" and parsed.hostname in EMBED_HOSTS else ""


# ---- media embeds -----------------------------------------------------------


def _oembed(http: httpx.Client, endpoint: str, url: str) -> dict:
    try:
        r = http.get(endpoint, params={"url": url, "format": "json"})
        return r.json() if r.status_code == 200 else {}
    except Exception:
        return {}


def _iframe_src(markup: str) -> str:
    m = re.search(r'<iframe[^>]+src="([^"]+)"', markup or "")
    return safe_embed_src(html.unescape(m.group(1))) if m else ""


def embed_for(url: str, http: httpx.Client) -> dict | None:
    """For known media hosts, return title/author/thumbnail and a vetted iframe src."""
    host = host_of(url).lower()
    if host in ("youtube.com", "m.youtube.com", "music.youtube.com", "youtu.be"):
        m = _YOUTUBE.search(url)
        if not m:
            return None
        info = _oembed(http, "https://www.youtube.com/oembed", url)
        return {
            "site": "YouTube",
            "title": info.get("title", ""),
            "author": info.get("author_name", ""),
            "thumbnail": info.get("thumbnail_url") or f"https://i.ytimg.com/vi/{m.group(1)}/hqdefault.jpg",
            "embed_src": f"https://www.youtube-nocookie.com/embed/{m.group(1)}",
        }
    if host in ("vimeo.com", "player.vimeo.com"):
        m = _VIMEO.search(url)
        if not m:
            return None
        info = _oembed(http, "https://vimeo.com/api/oembed.json", url)
        return {
            "site": "Vimeo",
            "title": info.get("title", ""),
            "author": info.get("author_name", ""),
            "thumbnail": info.get("thumbnail_url", ""),
            "embed_src": f"https://player.vimeo.com/video/{m.group(1)}",
        }
    for site, hosts, endpoint in (
        ("SoundCloud", ("soundcloud.com", "m.soundcloud.com"), "https://soundcloud.com/oembed"),
        ("Spotify", ("open.spotify.com",), "https://open.spotify.com/oembed"),
    ):
        if host in hosts:
            info = _oembed(http, endpoint, url)
            src = _iframe_src(info.get("html", ""))
            if not src:
                return None
            return {
                "site": site,
                "title": info.get("title", ""),
                "author": info.get("author_name", ""),
                "thumbnail": info.get("thumbnail_url", ""),
                "embed_src": src,
            }
    return None


# ---- pages and files --------------------------------------------------------


class _MetaParser(HTMLParser):
    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.title = ""
        self.meta: dict[str, str] = {}
        self._in_title = False
        self._title_done = False

    def handle_starttag(self, tag, attrs):
        if tag == "title" and not self._title_done:
            self._in_title = True
        elif tag == "meta":
            a = dict(attrs)
            key = (a.get("property") or a.get("name") or "").strip().lower()
            content = (a.get("content") or "").strip()
            if key and content and key not in self.meta:
                self.meta[key] = content

    def handle_endtag(self, tag):
        if tag == "title" and self._in_title:
            self._in_title = False
            self._title_done = True

    def handle_data(self, data):
        if self._in_title:
            self.title += data


def parse_page(markup: str, base_url: str) -> dict:
    parser = _MetaParser()
    try:
        parser.feed(markup)
    except Exception:
        pass
    meta = parser.meta

    def first(*keys: str) -> str:
        return next((meta[k] for k in keys if meta.get(k)), "")

    image = first("og:image:secure_url", "og:image", "og:image:url", "twitter:image", "twitter:image:src")
    return {
        "title": " ".join((first("og:title", "twitter:title") or parser.title).split()),
        "excerpt": " ".join(first("og:description", "description", "twitter:description").split())[:600],
        "site": first("og:site_name", "application-name") or host_of(base_url),
        "author": first("author", "article:author") if not first("author", "article:author").startswith("http") else "",
        "image": urljoin(base_url, image) if image else "",
    }


@dataclass
class Fetched:
    kind: str  # "page" | "file" | "error"
    url: str = ""  # final url after redirects
    mime: str = ""
    page: dict | None = None
    tmp: Path | None = None
    filename: str = ""
    error: str = ""
    markup: str = ""  # the page's html, kept for reader extraction


def _response_filename(response: httpx.Response) -> str:
    disposition = response.headers.get("content-disposition", "")
    m = re.search(r"filename\*\s*=\s*(?:UTF-8|utf-8)''([^;]+)", disposition)
    if m:
        return unquote(m.group(1)).strip()
    m = re.search(r'filename\s*=\s*"?([^";]+)"?', disposition)
    if m:
        return m.group(1).strip()
    return unquote(Path(urlparse(str(response.url)).path).name)


def _decode(data: bytes, response: httpx.Response) -> str:
    charset = response.charset_encoding
    if not charset:
        m = re.search(rb'<meta[^>]+charset=["\']?\s*([a-zA-Z0-9_-]+)', data[:4096])
        charset = m.group(1).decode("ascii", "ignore") if m else "utf-8"
    try:
        return data.decode(charset, errors="replace")
    except LookupError:
        return data.decode("utf-8", errors="replace")


def fetch(url: str, http: httpx.Client, new_tmp: Callable[[], Path]) -> Fetched:
    """GET a url. HTML is parsed for metadata; anything else is streamed to a temp file."""
    try:
        with http.stream("GET", url) as r:
            if r.status_code >= 400:
                return Fetched("error", url=url, error=f"HTTP {r.status_code}")
            mime = r.headers.get("content-type", "").split(";")[0].strip().lower()
            final = str(r.url)
            chunks = r.iter_bytes(65536)
            head = next(chunks, b"")
            looks_html = head[:512].lstrip().lower().startswith((b"<!doctype html", b"<html"))
            if mime in ("text/html", "application/xhtml+xml") or (not mime and looks_html):
                data = bytearray(head)
                for chunk in chunks:
                    data += chunk
                    if len(data) >= MAX_HTML_BYTES:
                        break
                markup = _decode(bytes(data), r)
                return Fetched("page", url=final, mime="text/html", page=parse_page(markup, final), markup=markup)
            tmp = new_tmp()
            size = 0
            try:
                with open(tmp, "wb") as f:
                    f.write(head)
                    size = len(head)
                    for chunk in chunks:
                        size += len(chunk)
                        if size > MAX_FILE_BYTES:
                            raise ValueError("file is larger than the download limit")
                        f.write(chunk)
            except BaseException:
                tmp.unlink(missing_ok=True)
                raise
            return Fetched("file", url=final, mime=mime, tmp=tmp, filename=_response_filename(r))
    except Exception as exc:  # network trouble should never lose the link itself
        return Fetched("error", url=url, error=str(exc) or exc.__class__.__name__)


def download_image(url: str, http: httpx.Client, new_tmp: Callable[[], Path]) -> tuple[Path, str] | None:
    """Download a (preview) image to a temp file. Returns (path, mime) or None."""
    if not re.match(r"^https?://", url or "", re.I):
        return None
    tmp = new_tmp()
    try:
        with http.stream("GET", url) as r:
            mime = r.headers.get("content-type", "").split(";")[0].strip().lower()
            if r.status_code >= 400 or (mime and not mime.startswith(("image/", "application/octet-stream"))):
                return None
            size = 0
            with open(tmp, "wb") as f:
                for chunk in r.iter_bytes(65536):
                    size += len(chunk)
                    if size > MAX_IMAGE_BYTES:
                        raise ValueError("image too large")
                    f.write(chunk)
        if size == 0:
            raise ValueError("empty image")
        return tmp, mime
    except Exception:
        tmp.unlink(missing_ok=True)
        return None


# ---- reader -------------------------------------------------------------------

MIN_READER_WORDS = 80


def extract_article(markup: str, url: str) -> str:
    """The page's main text as markdown (no images: the page's CSP only shows stored files).
    Empty when there's no real article to read."""
    if not markup:
        return ""
    # Older hand-made sites lay text out in a table and separate paragraphs with <br><br>;
    # the extractor would run all of it together. Only for pages written that way.
    breaks = re.compile(r"(?:<br\s*/?>\s*){2,}", re.I)
    if len(breaks.findall(markup)) > len(re.findall(r"<p[\s>]", markup, re.I)):
        markup = re.sub(r"</?(?:table|tbody|tr|td|font)\b[^>]*>", "", markup, flags=re.I)
        markup = breaks.sub("<p>", markup)
        markup = re.sub(r"<body\b([^>]*)>", r"<body\1><p>", markup, count=1, flags=re.I)  # the text before the first break
    import warnings

    with warnings.catch_warnings():
        warnings.simplefilter("ignore")
        import trafilatura

        try:
            text = trafilatura.extract(
                markup, url=url, output_format="markdown", include_links=True, include_images=False,
                include_comments=False, include_tables=True, favor_recall=True,
            ) or ""
        except Exception:
            return ""
    return text.strip() if len(text.split()) >= MIN_READER_WORDS else ""
