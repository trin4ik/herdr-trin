#!/usr/bin/env python3
"""Forward the agy status line and publish its Herdr labels independently."""

import json
import os
import shutil
import subprocess
import sys
import tempfile

sys.dont_write_bytecode = True
from label import publish


MAX_PAYLOAD = 1024 * 1024


def count(value):
    return value if type(value) is int and 0 <= value < 2**53 else ""


def update_labels(data):
    event = json.loads(data)
    model = event.get("model") or {}
    context = event.get("context_window") or {}
    publish(event.get("conversation_id"), model.get("display_name") or model.get("id"),
            (count(context.get("total_input_tokens")), count(context.get("context_window_size"))))


def publish_in_background(data):
    if not os.environ.get("HC_TERMINAL_ID"):
        return
    try:
        pid = os.fork()
    except OSError:
        return
    if pid:
        return
    try:
        # The child's lifetime must not hold the caller's stdout/stderr open.
        with open(os.devnull, "r+b", buffering=0) as null:
            for fd in (0, 1, 2):
                os.dup2(null.fileno(), fd)
        os.setsid()
        update_labels(data)
    except Exception:
        pass
    finally:
        os._exit(0)


def main(args):
    if args[:1] == ["--"]:
        command = args[1:]
    elif len(args) == 1:
        command = ["/bin/sh", "-c", args[0]]
    else:
        command = args

    source = sys.stdin.buffer
    data = source.read(MAX_PAYLOAD + 1)
    oversized = len(data) > MAX_PAYLOAD
    if not oversized:
        publish_in_background(data)
    if not command:
        print()
        return 0
    try:
        if oversized:
            # Skip label parsing but forward even oversized payloads unchanged.
            with tempfile.TemporaryFile() as stream:
                stream.write(data)
                shutil.copyfileobj(source, stream)
                stream.seek(0)
                result = subprocess.run(command, stdin=stream)
        else:
            result = subprocess.run(command, input=data)
    except FileNotFoundError:
        return 127
    except OSError:
        return 126
    return result.returncode if result.returncode >= 0 else 128 - result.returncode


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
