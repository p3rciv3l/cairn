"""Build the browser-only cairn (for GitHub Pages) into a folder of static files.

    uv run python pages/build.py                 # -> _site/, served under /cairn
    uv run python pages/build.py --base "" --out /tmp/site   # served at a domain's root

The frontend is cairn/static unchanged; the server is replaced by the real cairn library running
in Pyodide (pages/worker.js, pages/browser_backend.py). Pure-Python dependencies are vendored as
wheels pinned (and hash-checked) from uv.lock, so the site never installs anything from PyPI.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import shutil
import tomllib
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PAGES = ROOT / "pages"
STATIC = ROOT / "cairn" / "static"
# The modules the library needs (cli, server, config and importer stay on the desktop).
SOURCES = ["cairn/__init__.py", "cairn/db.py", "cairn/discover.py", "cairn/library.py", "cairn/store.py",
           "cairn/web.py"]
# Pure-Python wheels Pyodide doesn't ship. (Pillow and micropip come from Pyodide itself.)
WHEELS = ["markdown-it-py", "mdurl", "linkify-it-py", "uc-micro-py"]
CACHE = ROOT / ".cache" / "wheels"

BOOT_CSS = """<style>
#boot { position: fixed; inset: 0; z-index: 1000; display: grid; place-items: center; text-align: center;
  background: Canvas; color: CanvasText; font: 15px/1.5 system-ui, sans-serif; padding: 24px; }
#boot svg { width: 44px; height: 44px; fill: currentColor; opacity: .85; animation: boot-pulse 1.4s ease-in-out infinite; }
#boot .boot-msg { margin: 18px 0 4px; font-size: 17px; }
#boot .boot-sub { margin: 0; opacity: .6; max-width: 34em; }
#boot.failed svg { animation: none; opacity: .35; }
@keyframes boot-pulse { 50% { opacity: .35; } }
</style>"""


def locked_wheels() -> dict[str, dict]:
    lock = tomllib.loads((ROOT / "uv.lock").read_text())
    found = {}
    for package in lock["package"]:
        if package["name"] in WHEELS:
            wheel = next(w for w in package.get("wheels", []) if w["url"].endswith("-py3-none-any.whl"))
            found[package["name"]] = wheel
    return found


def fetch_wheel(wheel: dict) -> Path:
    name = wheel["url"].rsplit("/", 1)[1]
    want = wheel["hash"].removeprefix("sha256:")
    path = CACHE / name
    if not path.exists() or hashlib.sha256(path.read_bytes()).hexdigest() != want:
        CACHE.mkdir(parents=True, exist_ok=True)
        with urllib.request.urlopen(wheel["url"], timeout=60) as r:
            data = r.read()
        if hashlib.sha256(data).hexdigest() != want:
            raise SystemExit(f"{name}: hash does not match uv.lock")
        path.write_bytes(data)
    return path


def page_html(base: str) -> str:
    html = (STATIC / "index.html").read_text()
    html = html.replace('<html lang="en">', f'<html lang="en" data-base="{base}" data-owner="You">', 1)
    html = html.replace('<span class="avatar-dot">A</span>', '<span class="avatar-dot">Y</span>', 1)
    html = re.sub(r'(href|src)="/', rf'\1="{base}/', html)
    html = html.replace(
        f'<script src="{base}/static/theme.js"></script>',
        f'<script src="{base}/static/theme.js"></script>\n{BOOT_CSS}\n<script src="{base}/static/backend.js"></script>', 1)
    if f"{base}/static/backend.js" not in html:
        raise SystemExit("index.html changed: couldn't place backend.js after theme.js")
    return html


def build(out: Path, base: str) -> None:
    base = base.rstrip("/")
    if out.exists():
        shutil.rmtree(out)
    shutil.copytree(STATIC, out / "static", ignore=shutil.ignore_patterns(".DS_Store"))
    for name in ("backend.js", "worker.js"):
        shutil.copy2(PAGES / name, out / "static" / name)
    shutil.copy2(PAGES / "service_worker.js", out / "service_worker.js")  # its scope is its folder

    py = out / "static" / "py"
    (py / "cairn").mkdir(parents=True)
    for rel in SOURCES:
        shutil.copy2(ROOT / rel, py / rel)
    shutil.copy2(PAGES / "browser_backend.py", py / "browser_backend.py")
    (py / "wheels").mkdir()
    wheels = locked_wheels()
    names = []
    for package in WHEELS:
        if package in wheels:  # uc-micro-py is only needed by older linkify-it-py releases
            path = fetch_wheel(wheels[package])
            shutil.copy2(path, py / "wheels" / path.name)
            names.append(path.name)
    manifest = {"sources": SOURCES + ["browser_backend.py"], "wheels": names}
    (py / "manifest.json").write_text(json.dumps(manifest, indent=2))

    html = page_html(base)
    (out / "index.html").write_text(html)
    (out / "404.html").write_text(html)  # Pages answers unknown paths (/c/..., /b/...) with the app
    (out / ".nojekyll").write_text("")
    print(f"built {out} for {base or '/'}: {len(SOURCES) + 1} modules, wheels {', '.join(names)}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--out", type=Path, default=ROOT / "_site")
    parser.add_argument("--base", default="/cairn", help='path the site is served under ("" for a root)')
    args = parser.parse_args()
    build(args.out.resolve(), args.base)
