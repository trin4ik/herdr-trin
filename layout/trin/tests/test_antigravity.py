"""Offline checks for the SQLite bridge and agy terminal hook."""
import importlib.util
import json
import os
from pathlib import Path
import select
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[3]
BRIDGE = ROOT / "layout/trin/mods/trin-agents/providers/antigravity/bridge.py"
HOOK = ROOT / "integrations/antigravity/herdr-session/label.py"
STATUSLINE = HOOK.with_name("statusline.py")
SPEC = importlib.util.spec_from_file_location("agy_bridge", BRIDGE)
bridge = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(bridge)
LABEL_SPEC = importlib.util.spec_from_file_location("label", HOOK)
labels = importlib.util.module_from_spec(LABEL_SPEC)
LABEL_SPEC.loader.exec_module(labels)
STATUS_SPEC = importlib.util.spec_from_file_location("agy_statusline", STATUSLINE)
statusline = importlib.util.module_from_spec(STATUS_SPEC)
with patch.dict(sys.modules, label=labels):
    STATUS_SPEC.loader.exec_module(statusline)
ROOT_ID = "10000000-0000-0000-0000-000000000001"
CHILD = "10000000-0000-0000-0000-000000000002"
NESTED = "10000000-0000-0000-0000-000000000003"
OTHER = "10000000-0000-0000-0000-000000000004"
IDLE = bridge.IDLE
STAMP = "2026-12-08 14:06:16.99+00:00"
AFTER = 1_800_000_000_000
LATER = "2027-01-16 00:00:00+00:00"  # finished after Herdr started tracking (AFTER)


class AgyTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.dir = Path(temp.name)
        self.db = self.dir / "fixture.sqlite"
        self.state = self.dir / "marks.json"
        self.conn = sqlite3.connect(self.db)
        self.addCleanup(self.conn.close)
        self.conn.execute("PRAGMA journal_mode=WAL")
        self.conn.execute("""CREATE TABLE conversation_summaries (
                          conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT, last_modified_time TEXT,
                          workspace_uris TEXT, status TEXT, parent_conversation_id TEXT, nesting_depth INTEGER,
                          not_fully_idle INTEGER, last_user_input_time TEXT)""")

    def add(self, sid=ROOT_ID, *, status=IDLE, parent=None, depth=0, busy=False, title="Fixture", started=None):
        with self.conn:
            self.conn.execute("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                              (sid, title, "fallback\npreview", STAMP, '["file:///home/example/My%20Project"]',
                               status, parent, depth, busy, started))

    def rows(self):
        return {r["id"]: r for r in bridge.snapshot(self.db, self.state, [])["sessions"]}

    def test_root_running_child_depth_and_title_fallback(self):
        self.add(busy=True, title="")
        self.add(CHILD, parent=ROOT_ID, status=bridge.RUNNING)
        self.add(NESTED, depth=2, status=bridge.RUNNING)
        rows = self.rows()
        self.assertTrue(rows[ROOT_ID]["running"])
        self.assertFalse(rows[ROOT_ID]["unread"])
        self.assertEqual(rows[ROOT_ID]["title"], "fallback preview")
        self.assertEqual(rows[ROOT_ID]["folder"], "/home/example/My Project")
        self.assertEqual(rows[ROOT_ID]["updated"], 1796738776990)
        self.assertEqual(rows[CHILD]["parentID"], ROOT_ID)
        self.assertIsNotNone(rows[NESTED]["parentID"])
        with self.assertRaises(ValueError):
            bridge.mark(self.db, self.state, "close", NESTED)

    def test_close_running_then_idle_view_open_and_close_idle(self):
        self.add(busy=True)
        self.add(OTHER)
        with patch.object(bridge, "clock_ms", return_value=AFTER):
            bridge.mark(self.db, self.state, "close", ROOT_ID)
            self.assertEqual(self.state.stat().st_mode & 0o777, 0o600)
            self.assertEqual(bridge.read_marks(self.state), {bridge.SINCE: AFTER, ROOT_ID: {"closed": AFTER}})
            with self.conn:
                self.conn.execute("UPDATE conversation_summaries SET not_fully_idle = 0, last_modified_time = ?"
                                  " WHERE conversation_id = ?", (LATER, ROOT_ID))
            idle = self.rows()[ROOT_ID]
            self.assertTrue(idle["unread"])
            self.assertEqual(idle["closed"], AFTER)
            bridge.mark(self.db, self.state, "view", ROOT_ID, revision=1)
            self.assertTrue(self.rows()[ROOT_ID]["unread"])
            bridge.mark(self.db, self.state, "view", ROOT_ID, revision=idle["updated"])
            self.assertFalse(self.rows()[ROOT_ID]["unread"])
            bridge.mark(self.db, self.state, "open", ROOT_ID)
            self.assertIsNone(self.rows()[ROOT_ID]["closed"])
            self.assertEqual(bridge.read_marks(self.state)[ROOT_ID], {"viewed": idle["updated"]})
            bridge.mark(self.db, self.state, "close", OTHER)
            self.assertFalse(self.rows()[OTHER]["unread"])
            self.assertEqual(self.rows()[OTHER]["closed"], AFTER)

    def test_first_run_does_not_flood_work_with_old_results(self):
        self.add()
        with patch.object(bridge, "clock_ms", return_value=AFTER):
            self.assertFalse(self.rows()[ROOT_ID]["unread"])
        self.assertEqual(bridge.read_marks(self.state), {bridge.SINCE: AFTER})

    def test_turn_time_uses_now_while_running_and_last_modification_while_idle(self):
        started = "2026-12-08 14:06:13.99+00:00"
        start_ms = 1796738773990
        self.add(status=bridge.RUNNING, started=started)
        self.add(OTHER, started=started)
        self.add(NESTED, status=bridge.RUNNING)
        with patch.object(bridge, "clock_ms", return_value=start_ms + 8000):
            rows = self.rows()
        self.assertEqual(rows[ROOT_ID]["metrics"]["meta"], {
            "durationMode": "turn", "durationStartedAt": start_ms, "durationRunning": True,
            "durationReady": True, "durationMs": 8000,
        })
        self.assertEqual(rows[OTHER]["metrics"]["meta"]["durationMs"], 3000)
        self.assertIsNone(rows[NESTED]["metrics"]["meta"]["durationMs"])
        # Older indexes still list sessions without a start time.
        with self.conn:
            self.conn.execute("ALTER TABLE conversation_summaries RENAME TO summaries")
            self.conn.execute(f"CREATE VIEW conversation_summaries AS SELECT {bridge.COLUMNS} FROM summaries")
        self.assertFalse(self.rows()[ROOT_ID]["metrics"]["meta"]["durationReady"])

    def test_poll_waits_for_wal_or_state_with_no_real_sleep(self):
        self.add()
        initial = bridge.follow(self.db, self.state, {}, 0)
        with patch.object(bridge.time, "monotonic", return_value=1), patch.object(
            bridge.time, "sleep", side_effect=lambda _: self.add(OTHER)
        ) as sleep:
            response = bridge.follow(self.db, self.state, {"state": initial["state"]}, 1)
        sleep.assert_called_once_with(1)
        self.assertNotEqual(response["state"], initial["state"])
        self.assertEqual(len(response["sessions"]), 2)

    def test_missing_database_is_quiet_and_does_not_create_marks(self):
        result = bridge.follow(self.dir / "missing.sqlite", self.state, {}, 0)
        self.assertEqual(result, {"ok": True, "available": False})
        self.assertFalse(self.state.exists())

    def fake_hc(self, script):
        hc = self.dir / "hc"
        hc.write_text("#!/bin/sh\n" + script)
        hc.chmod(0o700)
        return dict(os.environ, PATH=str(self.dir), HC_TERMINAL_ID="t1", TMPDIR=str(self.dir),
                    AGY_TEST_TRACE=str(self.dir / "trace"))

    def test_hook_uses_root_id_and_labels_only_changes(self):
        trace = self.dir / "trace"
        env = self.fake_hc("printf '%s\\n' \"$@\" >> \"$AGY_TEST_TRACE\"\n")
        event = {"conversationId": CHILD, "rootConversationId": ROOT_ID, "modelName": "gemini-fixture"}

        def hook(payload, **overrides):
            result = subprocess.run([sys.executable, "-B", str(HOOK)], input=payload,
                                    text=True, capture_output=True, env={**env, **overrides}, check=True)
            self.assertEqual(result.stdout.strip(), "{}")
            self.assertEqual(result.stderr, "")

        hook("bad JSON")
        hook(json.dumps(event), HC_TERMINAL_ID="")
        hook(json.dumps(event), PATH=str(self.dir / "absent"))
        self.assertFalse(trace.exists())
        hook(json.dumps(event))
        hook(json.dumps(event))
        hook(json.dumps({**event, "modelName": "gemini-new"}))
        self.assertEqual(trace.read_text().splitlines(), [
            "label", "t1", f"agy.conversation={ROOT_ID}", "agy.model=gemini-fixture",
            "label", "t1", "agy.model=gemini-new",
        ])

    def test_statusline_changes_only_updated_labels_and_shares_hook_cache(self):
        env = self.fake_hc("printf '%s\\n' \"$@\" >> \"$AGY_TEST_TRACE\"\n")

        def update(tokens, model, **extra):
            statusline.update_labels(json.dumps({"conversation_id": ROOT_ID, "model": model, "context_window": {
                "total_input_tokens": tokens, "context_window_size": 200000,
            }, **extra}).encode())

        with patch.dict(os.environ, env), patch.object(labels.tempfile, "tempdir", str(self.dir)):
            labels.publish(ROOT_ID, "gemini-4-neon")
            update(0, {"display_name": "4 Neon High"})
            update(0, {"display_name": "4 Neon High"})
            labels.publish(ROOT_ID, "gemini-4-neon")
            update(128, {"display_name": "4 Neon High"})
            update(True, {"id": "gemini-4-hydrogen-medium"}, conversation_id=OTHER)
        trace = (self.dir / "trace").read_text().splitlines()
        self.assertEqual(trace, [
            "label", "t1", f"agy.conversation={ROOT_ID}", "agy.model=gemini-4-neon",
            "label", "t1", "agy.model=4 Neon High", "agy.context=0", "agy.context_size=200000",
            "label", "t1", "agy.context=128",
            "label", "t1", f"agy.conversation={OTHER}", "agy.model=gemini-4-hydrogen-medium", "agy.context=",
        ])

    def test_statusline_forwards_bytes_and_exit_before_label_update_finishes(self):
        env = self.fake_hc('exec 3<> "$AGY_TEST_RELEASE"\n'
                           'printf "%s\\n" "$@" > "$AGY_TEST_TRACE"\n'
                           'read -r release <&3\n')
        trace, release = self.dir / "trace", self.dir / "release"
        os.mkfifo(trace)
        os.mkfifo(release)
        trace_fd = os.open(trace, os.O_RDONLY | os.O_NONBLOCK)
        release_fd = os.open(release, os.O_RDWR | os.O_NONBLOCK)
        original = (b'{  "conversation_id": "' + ROOT_ID.encode() +
                    b'",\r\n "model": {"id":"gemini-4-neon-high"}, "context_window": {"total_input_tokens": 128} }\n')
        try:
            result = subprocess.run([str(STATUSLINE), "--", sys.executable, "-c",
                                     "import sys; sys.stdout.buffer.write(sys.stdin.buffer.read()); sys.exit(23)"],
                                    input=original, capture_output=True, timeout=1.5,
                                    env={**env, "PATH": f"{self.dir}:{os.defpath}", "AGY_TEST_RELEASE": str(release)})
            self.assertEqual((result.stdout, result.stderr, result.returncode), (original, b"", 23))
            self.assertTrue(select.select([trace_fd], [], [], 1)[0])
            os.set_blocking(trace_fd, True)
            with os.fdopen(trace_fd, "r", closefd=False) as output:
                self.assertEqual(output.read().splitlines(), [
                    "label", "t1", f"agy.conversation={ROOT_ID}", "agy.model=gemini-4-neon-high", "agy.context=128",
                ])
        finally:
            os.write(release_fd, b"done\n")
            os.close(release_fd)
            os.close(trace_fd)

    def test_statusline_shell_command_oversized_input_and_empty_output(self):
        oversized = (b"\xff\x00\n" * 360000)
        env = {**os.environ, "HC_TERMINAL_ID": "", "TMPDIR": str(self.dir)}
        result = subprocess.run([str(STATUSLINE), "cat; exit 29"], input=oversized,
                                capture_output=True, env=env, timeout=3)
        self.assertEqual((result.stdout, result.stderr, result.returncode), (oversized, b"", 29))
        result = subprocess.run([str(STATUSLINE)], input=b"bad JSON", capture_output=True, env=env, timeout=3)
        self.assertEqual((result.stdout, result.stderr, result.returncode), (b"\n", b"", 0))
