# cairn

A private place to collect images, links, notes and files into **channels**, and to connect the same
**block** to as many channels as you like. It runs on your own computer, keeps everything in one folder,
and has no accounts, no sharing and no limits.

![A channel in cairn](docs/channel.png)

It is an independent, from-scratch project in the spirit of channel-and-block tools such as Are.na. It is
not affiliated with Are.na and uses none of its code, name or assets; it can import channels you own there
(see below).

## Run it

```sh
./start --open
```

That is `uv run python -m cairn --open`: it installs what it needs on first run, serves the app at
<http://127.0.0.1:4747> and opens it. Stop it with `Ctrl-C`. Requires [uv](https://docs.astral.sh/uv/).

## Or use it in your browser

<https://p3rciv3l.github.io/cairn/> runs the same cairn with nothing to install: the real Python
library runs in your browser (Pyodide, in a Web Worker), and your library is kept in that browser's
storage, on your device. The first visit downloads about 15 MB. Differences from the desktop app:

- Saving a link only reads pages whose sites allow it from a browser (YouTube, Vimeo and Are.na do), so
  most links are kept with their address as the title and no preview; there is no Reader view.
- No video conversion, video stills or document thumbnails (those need ffmpeg and Quick Look).
- Importing from Are.na is the desktop command only. Clearing the site's data in your browser deletes
  the library: export channels you want to keep.

`pages/` holds what makes this work; `pages/deploy` rebuilds it and publishes it to the `gh-pages` branch.

## What it does

- **Channels** hold blocks and other channels. Drag tiles to reorder them.
- **Blocks** are images, notes (markdown), links, embeds (YouTube, Vimeo, SoundCloud, Spotify), video,
  audio, PDFs and any other file.
- **Add** by typing in the first tile, pasting anywhere on a channel (`⌘V` a link, text, or an image
  straight from the clipboard), or dropping files onto the page. Pasting several links, one per line,
  adds each of them.
- **Links** are saved with their title and preview image; a link that points straight at an image, PDF
  or other file saves the file itself. If a page can't be reached the link is still kept.
- **Connect** a block (or a whole channel) to any number of channels. Deleting a channel never deletes
  its blocks unless you ask it to.
- **Search** across titles, notes, descriptions, file names and link text, as you type.
- **Export** any channel as a zip of its files, notes and a `contents.json`.
- Light and dark themes, following the system unless you pick one with the round switch in the bottom-right corner.

| Key | |
| --- | --- |
| `/` | Search |
| `N` | New channel |
| `⌘V` | Paste into the open channel |
| `←` `→` | Previous / next block |
| `C` | Connect the open block |
| `E` | Edit the open block |
| `Esc` | Close |

## Where your library lives

```sh
./start path        # prints the folder
```

By default `~/Library/Application Support/cairn` (on Linux, `~/.local/share/cairn`): a SQLite database
(`cairn.db`) and a `files/` folder holding originals exactly as you added them, plus thumbnails. It is
deliberately outside this repository, so nothing you do with git can touch it.

**Backing up or moving the library is copying that folder** (with the app stopped). To keep it somewhere
else, set `CAIRN_HOME`:

```sh
CAIRN_HOME=~/somewhere/else ./start
```

## Bringing channels over from Are.na

```sh
./start import https://www.are.na/you/your-channel     # one channel (slug or url)
./start import --user your-profile-slug                # every channel that profile owns
```

This reads through Are.na's public API and copies what it finds: notes, original image files,
attachments, links and embeds (with their preview images), titles, descriptions, dates and order.

- Private channels need a personal access token: `--token …` or `ARENA_TOKEN=…`. The token is sent only
  to the API, never to the hosts the files come from.
- It is safe to run again: anything already imported is recognised, so a second run adds only what's new.
  A block that sits in several of your channels there becomes one block connected to several channels here.
- Channels connected inside a channel are skipped unless you add `--nested`.
- `--limit 10` takes only the first ten items, to try it out.
- The API allows about 30 requests a minute without a token, so large imports pause now and then.

## Settings

| Variable | Default | |
| --- | --- | --- |
| `CAIRN_HOME` | see above | Where the library is stored |
| `CAIRN_PORT` | `4747` | Port (or `--port`) |
| `CAIRN_ALLOWED_HOSTS` | | Extra `host:port` values to answer to, comma separated (see below) |
| `CAIRN_MAX_DOWNLOAD_MB` | `2048` | Largest file a saved link may download |
| `CAIRN_USER_AGENT` | a desktop browser | Sent when fetching link previews |

## Privacy and safety

- The server listens on `127.0.0.1` only and has no login, so it refuses any request that doesn't come
  from its own pages: other websites, and other apps running on `localhost`, cannot read or change your
  library through your browser.
- To reach it from another device (for example over Tailscale) run with `--host 0.0.0.0` and add the
  address you'll type to `CAIRN_ALLOWED_HOSTS`, e.g. `CAIRN_ALLOWED_HOSTS=my-mac:4747`. There is still no
  password, so only do this on a network you trust.
- The only outside requests it makes are the ones you ask for: fetching a link you save (the page, its
  preview image, or the file), and the import command.
- Uploaded files that could contain scripts (SVG, HTML) are always served inert.
- Thumbnails for PDFs and documents use macOS Quick Look, and video stills use `ffmpeg` if it is
  installed. Without them those blocks simply show a label instead.

## Working on it

```
cairn/
  library.py    channels, blocks, connections, search, export: all behaviour lives here
  store.py      content-addressed file storage and thumbnails
  web.py        fetching pages, files and embeds
  server.py     the JSON API and file serving
  importer.py   the Are.na import
  cli.py        ./start, ./start path, ./start import
  static/       the frontend: plain HTML, CSS and JavaScript modules, no build step
tests/
```

```sh
uv run pytest
```

The project is run straight from the source tree rather than installed as a package (see the note in
`pyproject.toml`), so always start it from this folder or through `./start`.
