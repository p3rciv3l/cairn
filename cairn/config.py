from __future__ import annotations

import os
import sys
from pathlib import Path

APP_NAME = "cairn"
DEFAULT_PORT = 4747


def data_home() -> Path:
    """Where the library (database + files) lives. Override with CAIRN_HOME."""
    env = os.environ.get("CAIRN_HOME")
    if env:
        return Path(env).expanduser().resolve()
    if sys.platform == "darwin":
        return Path.home() / "Library" / "Application Support" / APP_NAME
    base = os.environ.get("XDG_DATA_HOME") or str(Path.home() / ".local" / "share")
    return Path(base) / APP_NAME


def default_port() -> int:
    try:
        return int(os.environ.get("CAIRN_PORT", DEFAULT_PORT))
    except ValueError:
        return DEFAULT_PORT
