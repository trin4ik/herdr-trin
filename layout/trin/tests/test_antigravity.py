"""Offline checks for the SQLite bridge and agy terminal hook."""
import importlib.util
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[3]
BRIDGE = ROOT / "layout/trin/mods/trin-agents/providers/antigravity/bridge.py"
HOOK = ROOT / "integrations/antigravity/herdr-session/label.py"
SPEC = importlib.util.spec_from_file_location("agy_bridge", BRIDGE)
bridge = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(bridge)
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
        session = os.environ.get("OPENCODE_SESSION_ID")
        base = Path("/tmp/opencode") / session / "sessions-providers" if session else None
        if base is not None:
            base.mkdir(parents=True, exist_ok=True)
        temp = tempfile.TemporaryDirectory(dir=base)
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
                          not_fully_idle INTEGER)""")

    def add(self, sid=ROOT_ID, *, status=IDLE, parent=None, depth=0, busy=False, title="Fixture"):
        with self.conn:
            self.conn.execute("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                              (sid, title, "fallback\npreview", STAMP, '["file:///home/example/My%20Project"]',
                               status, parent, depth, busy))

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

    def test_hook_uses_root_id_and_labels_only_changes(self):
        trace = self.dir / "trace"
        hc = self.dir / "hc"
        hc.write_text("#!/bin/sh\nprintf '%s\\n' \"$@\" >> \"$AGY_TEST_TRACE\"\n")
        hc.chmod(0o700)
        env = dict(os.environ, PATH=str(self.dir), HC_TERMINAL_ID="t1", PLUGIN_DATA=str(self.dir / "plugin"),
                   AGY_TEST_TRACE=str(trace))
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
            "label", "t1", f"agy.conversation={ROOT_ID}", "agy.model=gemini-new",
        ])
