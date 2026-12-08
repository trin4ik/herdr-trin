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


ID = re.compile(r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}", re.IGNORECASE | re.ASCII)
KEYS = ("conversation", "model", "context", "context_size")


def cache_dir():
    # A statusLine command doesn't inherit the hook-specific PLUGIN_DATA.
    uid = os.getuid()
    path = Path(tempfile.gettempdir()) / f"herdr-agy-labels-{uid}"
    path.mkdir(mode=0o700, exist_ok=True)
    info = path.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != uid or info.st_mode & 0o077:
        raise ValueError()
    return path


def publish(conversation, model, context=None):
    terminal = os.environ.get("HC_TERMINAL_ID")
    hc = shutil.which("hc") if terminal else None
    if not hc or not isinstance(conversation, str) or not ID.fullmatch(conversation):
        return
    model = " ".join(model.split())[:128] if isinstance(model, str) else ""
    directory = cache_dir()
    key = hashlib.sha256(terminal.encode()).hexdigest()
    fd = os.open(directory / (key + ".json"), os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "r+", encoding="utf-8") as cache:
        fcntl.flock(cache, fcntl.LOCK_EX | fcntl.LOCK_NB)
        try:
            old = json.loads(cache.read(4096))
        except ValueError:
            old = {}
        if not isinstance(old, dict):
            old = {}
        current = old.copy() if old.get("conversation") == conversation else {"conversation": conversation}
        # The status line can include an effort suffix missing from the hook's model.
        if model and (context is not None or not current.get("status_model")):
            current["model"] = model
            current["status_model"] = context is not None
        if context is not None:
            current.update(context=context[0], context_size=context[1])
        if current == old:
            return
        changed = [f"agy.{key}={current.get(key, '')}" for key in KEYS
                   if old.get(key, "") != current.get(key, "")]
        if changed:
            subprocess.run([hc, "label", terminal, *changed], check=True, timeout=2,
                           stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        cache.seek(0)
        json.dump(current, cache)
        cache.truncate()


if __name__ == "__main__":
    try:
        event = json.load(sys.stdin)
        publish(event.get("rootConversationId"), event.get("modelName"))
    except Exception:
        pass
    print("{}")
