"""Antigravity CLI read model and local close/view marks (Python 3.9+)."""

from contextlib import closing
from datetime import datetime, timezone
import fcntl
import json
import os
from pathlib import Path
import re
import sqlite3
import sys
import tempfile
import time
from urllib.parse import unquote, urlsplit


ID = re.compile(r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}", re.IGNORECASE | re.ASCII)
RUNNING = "CASCADE_RUN_STATUS_RUNNING"
IDLE = "CASCADE_RUN_STATUS_IDLE"
COLUMNS = """conversation_id, title, preview, last_modified_time, workspace_uris, status,
             parent_conversation_id, nesting_depth, not_fully_idle"""


def read_db(db, sid=None):
    with closing(sqlite3.connect(db.resolve().as_uri() + "?mode=ro", uri=True, timeout=1)) as conn:
        conn.row_factory = sqlite3.Row
        columns = {row["name"] for row in conn.execute("PRAGMA table_info(conversation_summaries)")}
        started = "last_user_input_time" if "last_user_input_time" in columns else "NULL AS last_user_input_time"
        query = f"SELECT {COLUMNS}, {started} FROM conversation_summaries"
        if sid is not None:
            return conn.execute(query + " WHERE conversation_id = ?", (sid,)).fetchone()
        return conn.execute(query + " ORDER BY last_modified_time DESC, conversation_id").fetchall()


SINCE = "_since"


def read_marks(path):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return {}


def baseline(path):
    """First run: results finished before Herdr started tracking are not news."""
    if path.exists():
        return
    path.parent.mkdir(parents=True, exist_ok=True)
    lock = os.open(path.with_suffix(".lock"), os.O_WRONLY | os.O_CREAT, 0o600)
    try:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if not path.exists():
            write_marks(path, {SINCE: clock_ms()})
    finally:
        os.close(lock)


def write_marks(path, marks):
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent, delete=False) as stream:
        temp = Path(stream.name)
        try:
            json.dump(marks, stream, separators=(",", ":"))
            stream.flush()
            os.fsync(stream.fileno())
            os.replace(temp, path)
        finally:
            temp.unlink(missing_ok=True)


def clock_ms():
    return time.time_ns() // 1_000_000


def busy(row):
    return row["status"] == RUNNING or bool(row["not_fully_idle"])


def parent(row):
    # Some nested conversations have a depth but no parent ID.
    return row["parent_conversation_id"] or ("nested" if (row["nesting_depth"] or 0) > 0 else None)


def mark(db, path, action, sid, revision=None):
    if not isinstance(sid, str) or not ID.fullmatch(sid):
        raise ValueError()
    baseline(path)
    lock = os.open(path.with_suffix(".lock"), os.O_WRONLY | os.O_CREAT, 0o600)
    try:
        fcntl.flock(lock, fcntl.LOCK_EX)
        row = read_db(db, sid)
        if row is None or parent(row):
            raise ValueError()
        if action == "view" and revision is not None and (
            busy(row) or row["status"] != IDLE or revision != stamp_ms(row["last_modified_time"])
        ):
            return {"ok": True}
        marks = read_marks(path)
        item = marks.get(sid, {}).copy()
        now = clock_ms()
        # Seen means seen up to the last change, even if the clocks disagree.
        seen = max(now, stamp_ms(row["last_modified_time"]))
        if action == "close":
            item["closed"] = now
            if row["status"] == IDLE and not busy(row):
                item["viewed"] = seen
        elif action == "open":
            item.pop("closed", None)
        else:  # view
            item["viewed"] = seen
        if item:
            marks[sid] = item
        else:
            marks.pop(sid, None)
        write_marks(path, marks)
    finally:
        os.close(lock)
    return {"ok": True, **({"closed": now} if action == "close" else {})}


def folder(value):
    try:
        uris = json.loads(value or "[]")
    except (TypeError, ValueError):
        return None
    if not isinstance(uris, list):
        return None
    for uri in uris:
        if not isinstance(uri, str):
            continue
        try:
            parsed = urlsplit(uri)
        except ValueError:
            continue
        if parsed.scheme == "file" and parsed.netloc in ("", "localhost") and parsed.path.startswith("/"):
            return unquote(parsed.path)
    return None


def stamp_ms(value):
    if isinstance(value, str):
        try:
            # Python 3.9 expects 3 or 6 fractional digits; SQLite also emits 1, 2, etc.
            normalized = re.sub(r"\.(\d+)", lambda match: "." + match[1][:6].ljust(6, "0"), value, count=1)
            stamp = datetime.fromisoformat(normalized.replace("Z", "+00:00"))
            return int((stamp if stamp.tzinfo else stamp.replace(tzinfo=timezone.utc)).timestamp() * 1000)
        except (ValueError, OverflowError):
            pass
    return 0


def short(value):
    return " ".join(value.split())[:160] if isinstance(value, str) else ""


def snapshot(db, path, folders):
    baseline(path)
    marks = read_marks(path)
    since = marks.get(SINCE, 0) if isinstance(marks.get(SINCE), int) else 0
    now, rows = clock_ms(), []
    for row in read_db(db):
        sid = row["conversation_id"]
        if not isinstance(sid, str) or not ID.fullmatch(sid):
            continue
        item = marks.get(sid, {})
        running = busy(row)
        idle = row["status"] == IDLE and not running
        updated = stamp_ms(row["last_modified_time"])
        started = stamp_ms(row["last_user_input_time"])
        end = now if running else updated if idle else 0
        duration = max(0, end - started) if started and end else None
        rows.append({
            "id": sid, "title": short(row["title"]) or short(row["preview"]) or "Antigravity",
            "folder": folder(row["workspace_uris"]), "parentID": parent(row), "archived": False,
            "running": running, "unread": idle and updated > max(item.get("viewed", 0), since),
            "closed": item.get("closed"), "outcome": "succeeded" if idle else None, "updated": updated,
            "metrics": {"meta": {"durationMode": "turn", "durationStartedAt": started or None,
                                 "durationRunning": running, "durationReady": duration is not None,
                                 "durationMs": duration}},
        })
    paths = {}
    for value in {r["folder"] for r in rows}.union(f for f in folders[:256] if isinstance(f, str)):
        if not value:
            continue
        try:
            real = os.path.realpath(value)
        except (OSError, ValueError):
            continue
        if real != value:
            paths[value] = real
    return {"ok": True, "sessions": rows, "paths": paths}


def version(db, path):
    versions = []
    for file in (db, Path(str(db) + "-wal"), path):
        try:
            st = file.stat()
            # Strings round-trip exactly through Herdr JS, unlike nanosecond integers.
            versions.append(f"{st.st_ino}:{st.st_mtime_ns}:{st.st_size}")
        except FileNotFoundError:
            versions.append(None)
    return versions


def follow(db, path, request, started):
    if db.exists():
        baseline(path)
    current = version(db, path)
    while current[0] is not None and current == request.get("state"):
        remaining = started + 15 - time.monotonic()
        if remaining <= 0:
            break
        time.sleep(min(1, remaining))
        current = version(db, path)
    if current[0] is None:
        return {"ok": True, "available": False}
    # Publish the stamp from before the read so a concurrent update triggers a new read.
    return {**snapshot(db, path, request.get("folders", [])), "state": current}


def main():
    started = time.monotonic()
    db = Path(os.environ.get("TRIN_AGY_DB") or Path.home() / ".gemini/antigravity-cli/conversation_summaries.db")
    path = Path(os.environ.get("TRIN_AGY_STATE") or Path.home() / ".local/state/trin-agents/antigravity.json")
    try:
        request = json.loads("".join(sys.argv[1:]))
        action = request.get("action")
        if action in ("close", "open", "view"):
            result = mark(db, path, action, request["sessionID"], request.get("revision"))
        elif action is None:
            result = follow(db, path, request, started)
        else:
            result = {"ok": False}
    except Exception:
        # No DB paths, preview bodies or process details in errors sent to Herdr.
        result = {"ok": False}
    print(json.dumps(result, ensure_ascii=False, separators=(",", ":")))


if __name__ == "__main__":
    main()
