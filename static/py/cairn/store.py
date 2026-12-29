"""Content-addressed file storage plus thumbnails.

Layout under the files dir:
    o/ab/<sha256>.<ext>   originals, exactly as added
    t/ab/<sha256>.webp    grid thumbnails
    d/ab/<sha256>.webp    large previews (only when the original is huge or not browser-friendly)
    tmp/                  in-flight uploads and downloads
"""

from __future__ import annotations

import hashlib
import json
import mimetypes
import os
import re
import shutil
import subprocess
import sys
import tempfile
import uuid
from pathlib import Path

from PIL import Image, ImageOps

Image.MAX_IMAGE_PIXELS = 300_000_000

THUMB_PX = 640
MEDIUM_PX = 1280
DISPLAY_PX = 2400
HUGE_PX = 3600
WEB_IMAGE_MIMES = {"image/jpeg", "image/png", "image/gif", "image/webp", "image/avif", "image/svg+xml"}

for _mime, _ext in {
    "image/webp": ".webp",
    "image/avif": ".avif",
    "image/heic": ".heic",
    "image/heif": ".heif",
    "text/markdown": ".md",
    "audio/mp4": ".m4a",
    "audio/flac": ".flac",
    "video/quicktime": ".mov",
    "application/epub+zip": ".epub",
}.items():
    mimetypes.add_type(_mime, _ext)

QUICKLOOK_MIMES = {
    "application/pdf",
    "application/rtf",
    "text/rtf",
    "application/msword",
    "application/vnd.ms-excel",
    "application/vnd.ms-powerpoint",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
}


def clean_ext(filename: str, mime: str = "") -> str:
    ext = Path(filename).suffix.lower()
    if not re.fullmatch(r"\.[a-z0-9]{1,10}", ext):
        ext = mimetypes.guess_extension(mime or "") or ""
    return ext


class Store:
    def __init__(self, root: Path):
        self.root = root.resolve()
        for name in ("o", "t", "d", "tmp"):
            (self.root / name).mkdir(parents=True, exist_ok=True)

    def path(self, rel: str) -> Path:
        p = (self.root / rel).resolve()
        if not p.is_relative_to(self.root):
            raise ValueError("path escapes the store")
        return p

    def new_tmp(self, suffix: str = "") -> Path:
        return self.root / "tmp" / (uuid.uuid4().hex + suffix)

    def adopt(self, tmp: Path, ext: str) -> tuple[str, int]:
        """Move a finished temp file into the store. Returns (relative path, size)."""
        digest = hashlib.sha256()
        with open(tmp, "rb") as f:
            for chunk in iter(lambda: f.read(1 << 20), b""):
                digest.update(chunk)
        sha = digest.hexdigest()
        rel = f"o/{sha[:2]}/{sha}{ext}"
        dest = self.root / rel
        size = tmp.stat().st_size
        if dest.exists():
            tmp.unlink()
        else:
            dest.parent.mkdir(parents=True, exist_ok=True)
            os.replace(tmp, dest)
        return rel, size

    def remove(self, rel: str) -> None:
        if not rel:
            return
        try:
            self.path(rel).unlink(missing_ok=True)
        except (ValueError, OSError):
            pass

    # ---- derivatives ----------------------------------------------------

    def _derived(self, rel: str, bucket: str) -> str:
        stem = Path(rel).stem
        return f"{bucket}/{stem[:2]}/{stem}.webp"

    def _save_webp(self, im: Image.Image, rel: str, quality: int) -> str:
        dest = self.root / rel
        dest.parent.mkdir(parents=True, exist_ok=True)
        im.save(dest, "WEBP", quality=quality, method=4)
        return rel

    def _open_via_sips(self, src: Path) -> Image.Image | None:
        """macOS can decode formats Pillow can't (HEIC, some RAW); borrow that."""
        if sys.platform != "darwin" or not shutil.which("sips"):
            return None
        tmp = self.new_tmp(".jpg")
        try:
            subprocess.run(
                ["sips", "-s", "format", "jpeg", str(src), "--out", str(tmp)],
                capture_output=True, timeout=40, check=True,
            )
            im = Image.open(tmp)
            im.load()
            return im
        except Exception:
            return None
        finally:
            tmp.unlink(missing_ok=True)

    def image_derivatives(self, rel: str, mime: str) -> dict | None:
        """Thumbnail (and display copy if needed) for an image. None when it isn't a readable image."""
        if mime == "image/svg+xml":
            return {"thumb": rel, "display": "", "width": None, "height": None, "mime": mime}
        src = self.path(rel)
        detected = mime
        try:
            im = Image.open(src)
            detected = Image.MIME.get(im.format or "", mime)
        except Exception:
            im = self._open_via_sips(src)
            if im is None:
                return None
        try:
            with im:
                animated = bool(getattr(im, "is_animated", False))
                if animated:
                    im.seek(0)
                frame = ImageOps.exif_transpose(im)
                width, height = frame.size
                has_alpha = frame.mode in ("RGBA", "LA", "PA") or "transparency" in frame.info
                frame = frame.convert("RGBA" if has_alpha else "RGB")
                out = {"thumb": "", "display": "", "width": width, "height": height, "mime": detected,
                       "animated": animated}
                thumb = frame.copy()
                thumb.thumbnail((THUMB_PX, THUMB_PX), Image.Resampling.LANCZOS)
                out["thumb"] = self._save_webp(thumb, self._derived(rel, "t"), 82)
                if detected not in WEB_IMAGE_MIMES or (max(width, height) > HUGE_PX and not animated):
                    big = frame.copy()
                    big.thumbnail((DISPLAY_PX, DISPLAY_PX), Image.Resampling.LANCZOS)
                    out["display"] = self._save_webp(big, self._derived(rel, "d"), 88)
                return out
        except Exception:
            return None

    def medium(self, rel: str) -> str:
        """A 1280px copy for sharp tiles on zoomed or high-density screens, made on first use."""
        out = self._derived(rel, "m")
        if (self.root / out).is_file():
            return out
        try:
            with Image.open(self.path(rel)) as im:
                frame = ImageOps.exif_transpose(im)
                frame = frame.convert("RGBA" if frame.mode in ("RGBA", "LA", "PA") else "RGB")
                frame.thumbnail((MEDIUM_PX, MEDIUM_PX), Image.Resampling.LANCZOS)
                return self._save_webp(frame, out, 86)
        except Exception:
            return ""

    def _thumb_from(self, picture: Path, rel: str) -> str:
        try:
            with Image.open(picture) as im:
                frame = im.convert("RGBA" if im.mode in ("RGBA", "LA", "PA") else "RGB")
                frame.thumbnail((THUMB_PX, THUMB_PX), Image.Resampling.LANCZOS)
                return self._save_webp(frame, self._derived(rel, "t"), 82)
        except Exception:
            return ""

    def video_poster(self, rel: str) -> str:
        """A still from a video, if ffmpeg is installed."""
        if not shutil.which("ffmpeg"):
            return ""
        src = self.path(rel)
        tmp = self.new_tmp(".jpg")
        try:
            for seek in ("1", "0"):
                try:
                    subprocess.run(
                        ["ffmpeg", "-v", "error", "-y", "-ss", seek, "-i", str(src),
                         "-frames:v", "1", "-vf", f"scale='min({THUMB_PX},iw)':-2", str(tmp)],
                        capture_output=True, timeout=60,
                    )
                except Exception:
                    return ""
                if tmp.exists() and tmp.stat().st_size > 0:
                    return self._thumb_from(tmp, rel)
            return ""
        finally:
            tmp.unlink(missing_ok=True)

    def media_info(self, rel: str) -> dict:
        """Duration (seconds) and picture size of a video or audio file, if ffprobe is installed."""
        if not shutil.which("ffprobe"):
            return {}
        try:
            done = subprocess.run(
                ["ffprobe", "-v", "error", "-print_format", "json", "-show_format", "-show_streams", str(self.path(rel))],
                capture_output=True, timeout=60, text=True,
            )
            data = json.loads(done.stdout or "{}")
        except Exception:
            return {}
        info: dict = {}
        try:
            info["duration"] = round(float(data.get("format", {}).get("duration")), 2)
        except (TypeError, ValueError):
            pass
        streams = data.get("streams") or []
        video = next((st for st in streams if st.get("codec_type") == "video" and not st.get("disposition", {}).get("attached_pic")), None)
        if video:
            info.update(width=video.get("width"), height=video.get("height"), vcodec=video.get("codec_name", ""))
        audio = next((st for st in streams if st.get("codec_type") == "audio"), None)
        if audio:
            info["acodec"] = audio.get("codec_name", "")
        return info

    def playable_copy(self, rel: str) -> str:
        """Convert a video browsers can't play into H.264/AAC mp4. Returns the copy's path, or ""."""
        if not shutil.which("ffmpeg"):
            return ""
        stem = Path(rel).stem
        out_rel = f"v/{stem[:2]}/{stem}.mp4"
        out = self.path(out_rel)
        if out.exists() and out.stat().st_size:
            return out_rel
        out.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.new_tmp(".mp4")
        try:
            done = subprocess.run(
                ["ffmpeg", "-v", "error", "-y", "-i", str(self.path(rel)), "-map", "0:v:0?", "-map", "0:a:0?",
                 "-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-pix_fmt", "yuv420p",
                 "-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2", "-c:a", "aac", "-b:a", "160k",
                 "-movflags", "+faststart", str(tmp)],
                capture_output=True, timeout=60 * 60,
            )
            if done.returncode != 0 or not tmp.exists() or not tmp.stat().st_size:
                return ""
            os.replace(tmp, out)
            return out_rel
        except Exception:
            return ""
        finally:
            tmp.unlink(missing_ok=True)

    def quicklook_thumb(self, rel: str, mime: str) -> str:
        """First-page preview for documents via macOS Quick Look."""
        if mime not in QUICKLOOK_MIMES or sys.platform != "darwin" or not shutil.which("qlmanage"):
            return ""
        src = self.path(rel)
        with tempfile.TemporaryDirectory(dir=self.root / "tmp") as scratch:
            try:
                subprocess.run(
                    ["qlmanage", "-t", "-s", str(THUMB_PX), "-o", scratch, str(src)],
                    capture_output=True, timeout=10,  # it can hang on damaged files; a preview isn't worth the wait
                )
            except Exception:
                return ""
            pictures = sorted(Path(scratch).glob("*.png"))
            return self._thumb_from(pictures[0], rel) if pictures else ""
