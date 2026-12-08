#!/usr/bin/env python3
"""Fail-open Antigravity CLI hook for Herdr terminal labels."""

import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
import tempfile


def cache_dir():
    data = os.environ.get("PLUGIN_DATA")
    if data:
        path = Path(data)
        path.mkdir(parents=True, mode=0o700, exist_ok=True)
        return path
    uid = os.getuid()
    path = Path(tempfile.gettempdir()) / f"herdr-agy-labels-{uid}"
    path.mkdir(mode=0o700, exist_ok=True)
    info = path.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != uid or info.st_mode & 0o077:
        raise ValueError()
    return path


def label():
    terminal = os.environ.get("HC_TERMINAL_ID")
    hc = shutil.which("hc") if terminal else None
    if not hc:
        return
    event = json.load(sys.stdin)
    root = event.get("rootConversationId")
    if not isinstance(root, str) or not re.fullmatch(r"[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}", root):
        return
    model = event.get("modelName")
    model = " ".join(model.split())[:128] if isinstance(model, str) else ""
    directory = cache_dir()
    key = hashlib.sha256(terminal.encode()).hexdigest()
    fd = os.open(directory / key, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "r+", encoding="utf-8") as cache:
        fcntl.flock(cache, fcntl.LOCK_EX | fcntl.LOCK_NB)
        old = cache.read(512)
        if not model and old.startswith(root + "\n"):
            model = old.split("\n", 1)[1]
        current = f"{root}\n{model}"
        if current == old:
            return
        result = subprocess.run([hc, "label", terminal, f"agy.conversation={root}", f"agy.model={model}"],
                                stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                timeout=3)
        if result.returncode == 0:
            cache.seek(0)
            cache.write(current)
            cache.truncate()


if __name__ == "__main__":
    try:
        label()
    except Exception:
        pass
    print("{}")
