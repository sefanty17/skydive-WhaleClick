"""Read existing project credentials without importing any desktop session."""
from __future__ import annotations

import os
from pathlib import Path
import re

ROOT = Path(__file__).resolve().parents[1]
_KEY_RE = re.compile(
    r"^[ \t]*(?:PERCH_)?DEEPSEEK_API_KEY[ \t]*[:=][ \t]*[\"']?(sk-[A-Za-z0-9_-]+)",
    re.MULTILINE,
)

def _load_api_key() -> str | None:
    # A project override is encrypted for this Windows user. Never fall back
    # to billing the shared account if the configured key cannot be read.
    local = ROOT / ".work" / "perch-local" / "deepseek.dpapi"
    if local.is_file():
        try:
            import pywintypes
            import win32crypt
        except ImportError:
            return None
        try:
            key = win32crypt.CryptUnprotectData(local.read_bytes(), None, None, None, 1)[1].decode()
            return key if key.startswith("sk-") else None
        except (OSError, UnicodeError, pywintypes.error):
            return None
    key = os.environ.get("DEEPSEEK_API_KEY", "").strip()
    if key.startswith("sk-"):
        return key
    try:
        content = (Path.home() / ".dsh" / ".credentials.yaml").read_text(encoding="utf-8-sig")
    except (OSError, UnicodeError):
        return None
    match = _KEY_RE.search(content)
    return match.group(1) if match else None
