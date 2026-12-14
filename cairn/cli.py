from __future__ import annotations

import argparse
import os
import sys
import threading
import webbrowser

from . import __version__
from .config import data_home, default_port


def _serve(args: argparse.Namespace) -> None:
    import uvicorn

    from .library import Library
    from .server import create_app

    home = data_home()
    allowed = {f"127.0.0.1:{args.port}", f"localhost:{args.port}", f"[::1]:{args.port}"}
    allowed |= {h.strip() for h in os.environ.get("CAIRN_ALLOWED_HOSTS", "").split(",") if h.strip()}
    lib = Library(home)
    lib.warm_media()
    app = create_app(lib, allowed_hosts=allowed)
    url = f"http://127.0.0.1:{args.port}"
    print(f"cairn {__version__}\n  library  {home}\n  open     {url}", flush=True)
    if args.open:
        threading.Timer(0.8, webbrowser.open, [url]).start()
    uvicorn.run(app, host=args.host, port=args.port, log_level="warning")


def _path(_: argparse.Namespace) -> None:
    print(data_home())


def _import(args: argparse.Namespace) -> None:
    from .importer import run

    sys.exit(run(args))


def main() -> None:
    parser = argparse.ArgumentParser(prog="cairn", description="A private library of connected channels and blocks.")
    parser.add_argument("--version", action="version", version=__version__)
    sub = parser.add_subparsers(dest="command")

    serve = sub.add_parser("serve", help="run the app (default)")
    for p in (parser, serve):
        p.add_argument("--port", type=int, default=default_port(), help="port to listen on (default %(default)s)")
        p.add_argument("--host", default="127.0.0.1", help="address to bind (default %(default)s)")
        p.add_argument("--open", action="store_true", help="open the app in your browser")
    serve.set_defaults(func=_serve)

    where = sub.add_parser("path", help="print where the library is stored")
    where.set_defaults(func=_path)

    imp = sub.add_parser("import", help="copy channels you own on Are.na into this library")
    imp.add_argument("channels", nargs="*", help="channel slugs or urls, e.g. https://www.are.na/you/my-channel")
    imp.add_argument("--user", default="", help="import every channel this profile owns (profile slug or url)")
    imp.add_argument("--token", default=os.environ.get("ARENA_TOKEN", ""),
                     help="personal access token, needed for private channels (or set ARENA_TOKEN)")
    imp.add_argument("--nested", action="store_true", help="also import channels connected inside a channel")
    imp.add_argument("--into", default="", help="title for the local channel (when importing a single channel)")
    imp.add_argument("--limit", type=int, default=0, help="only take the first N items of each channel (to try it out)")
    imp.set_defaults(func=_import)

    args = parser.parse_args()
    (getattr(args, "func", None) or _serve)(args)


if __name__ == "__main__":
    main()
