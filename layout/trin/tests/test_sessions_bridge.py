"""Offline fixtures for the OpenCode read model, event lease and close/open PATCH."""
from contextlib import contextmanager
import importlib.util
import json
from pathlib import Path
import time
import unittest
from unittest.mock import patch


SPEC = importlib.util.spec_from_file_location(
    "sessions_bridge", Path(__file__).parents[1] / "mods/trin-agents/providers/opencode/bridge.py",
)
bridge = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(bridge)
NOW = 3 * bridge.DAY


def session(sid, **extra):
    return {"id": sid, "location": {"directory": "/fixture"}, "title": sid,
            "time": {"created": NOW, "updated": NOW}, **extra}


class API:
    identity = "fixture"

    def __init__(self, values):
        self.values = values
        self.calls = []
        self.deadline = time.monotonic() + 5

    def get(self, path, **query):
        self.calls.append(("GET", path, query))
        value = self.values[path]
        return value(query) if callable(value) else value

    def request(self, path, *, payload, method="PATCH"):
        self.calls.append((method, path, payload))


class BridgeTests(unittest.TestCase):
    def test_missing_service_file_is_an_outage_once_opencode_has_run_here(self):
        import tempfile
        with tempfile.TemporaryDirectory() as home, patch.dict("os.environ", {"XDG_STATE_HOME": home}), \
                patch.object(bridge.shutil, "which", return_value=None):
            with self.assertRaises(bridge.NotInstalled):
                bridge.API(time.monotonic() + 1)
            # A hub restart removes service.json; opencode is not on exec's PATH.
            (Path(home) / "opencode").mkdir()
            with self.assertRaises(FileNotFoundError):
                bridge.API(time.monotonic() + 1)

    def test_sse_filters_deltas_and_background_metrics_and_handles_split_frames(self):
        data = 'data: {"type":"session.renamed",\ndata: "data":{"sessionID":"ses_a","title":"Ё"}}\r\n\r\n'.encode()
        parser = bridge.SSE()
        split = data.index("Ё".encode()) + 1
        self.assertEqual(parser.feed(data[:split]), [])
        events = parser.feed(data[split:]) + [
            {"type": "session.usage.updated", "data": {"sessionID": "ses_b"}},
            {"type": "session.step.ended", "data": {"sessionID": "ses_a"}},
            {"type": "session.text.delta", "data": {"sessionID": "ses_a", "text": "fixture content"}},
        ]
        self.assertEqual(bridge.invalidations(events, {"ses_a"}),
                         {("session.renamed", "ses_a"), ("session.step.ended", "ses_a")})
        with self.assertRaises(bridge.Unavailable):
            parser.feed(b"x" * (1024 * 1024 + 1))

    def test_follow_subscribes_before_reads_and_resumes_on_event(self):
        api = API({"/api/session": {"data": []}, "/api/session/active": {"data": {}}})
        calls = []

        @contextmanager
        def subscribe(_):
            calls.append("subscribe")
            yield "response", "socket"

        def wait(*args):
            self.assertEqual(args[0:2], ("response", "socket"))
            self.assertEqual(api.calls[-1][1], "/api/session")
            calls.append("wait")
            return {("session.renamed", "ses_a")}

        with patch.object(bridge, "subscribe", subscribe), patch.object(bridge, "wait_events", wait):
            packet = bridge.follow(api, {}, 0)
            self.assertEqual(calls, ["subscribe"])
            self.assertTrue(packet["ok"])
            second = bridge.follow(api, {"state": packet["state"]}, 0)
            self.assertEqual(calls, ["subscribe", "subscribe", "wait"])
            self.assertEqual(second["sessions"], [])

    def test_recent_cursor_and_active_or_attached_outside_the_window(self):
        old = {"created": 100, "updated": 200}
        past = session("ses_old", time=old)
        active = session("ses_running", time=old)
        opened = session("ses_attached", time=old)

        def pages(query):
            if query.get("cursor"):
                self.assertEqual(query["cursor"], "next")
                return {"data": [past], "cursor": {"next": "older"}}
            return {"data": [session("ses_recent")], "cursor": {"next": "next"}}

        api = API({
            "/api/session": pages, "/api/session/active": {"data": {"ses_running": {"type": "running"}}},
            "/api/session/ses_running": {"data": active}, "/api/session/ses_attached": {"data": opened},
        })
        items, running = bridge.read_sessions(api, {"ses_attached"}, NOW)
        self.assertEqual(set(items), {"ses_recent", "ses_running", "ses_attached"})
        self.assertEqual(running, {"ses_running"})
        self.assertEqual(sum(path == "/api/session" for _, path, _ in api.calls), 2)

    def test_close_replaces_full_metadata_keeps_other_keys_and_sees_a_finished_result(self):
        path = "/api/session/ses_a"
        api = API({path: {"data": session("ses_a", time={"idle": 50, "viewed": 10},
                                         metadata={"other": 1, "herdr": {"owner": "ses_parent", "category": "x"}})},
                   "/api/session/active": {"data": {}}})
        bridge.close_session(api, "ses_a", 99)
        self.assertEqual([c for c in api.calls if c[0] != "GET"], [
            ("PATCH", path, {"metadata": {"other": 1, "herdr": {"owner": "ses_a", "closed": 99}}}),
            ("POST", path + "/view", {"idle": 50}),
        ])

    def test_closing_a_running_session_leaves_its_later_result_unread(self):
        path = "/api/session/ses_a"
        api = API({path: {"data": session("ses_a", time={"idle": 50, "viewed": 10})},
                   "/api/session/active": {"data": {"ses_a": {"type": "running"}}}})
        bridge.close_session(api, "ses_a", 99)
        self.assertEqual([c[0] for c in api.calls if c[0] != "GET"], ["PATCH"])

    def test_subagents_cannot_be_closed_and_open_clears_only_its_own_mark(self):
        api = API({"/api/session/ses_child": {"data": session("ses_child", parentID="ses_a")}})
        with self.assertRaises(bridge.Unavailable):
            bridge.close_session(api, "ses_child", 99)
        path = "/api/session/ses_a"
        api = API({path: {"data": session("ses_a", metadata={"k": 2, "herdr": {"owner": "ses_a", "closed": 5}})}})
        bridge.open_session(api, "ses_a")
        self.assertEqual(api.calls[-1], ("PATCH", path, {"metadata": {"k": 2, "herdr": {"owner": "ses_a"}}}))
        api = API({path: {"data": session("ses_a")}})
        bridge.open_session(api, "ses_a")
        self.assertEqual([c[0] for c in api.calls], ["GET"])

    def test_metrics_only_for_sessions_that_can_be_in_work(self):
        closed = {"herdr": {"owner": "ses_closed", "closed": 1}}
        rows = [session("ses_work"), session("ses_closed", metadata=closed),
                session("ses_reopened", metadata={"herdr": {"owner": "ses_reopened", "closed": 1}}),
                session("ses_child", parentID="ses_work"), session("ses_stand", time={"updated": NOW, "archived": NOW})]
        api = API({"/api/session": {"data": rows}, "/api/session/active": {"data": {}}, "/api/debug/location": [],
                   "/api/session/ses_work/message": {"data": []}, "/api/session/ses_reopened/message": {"data": []}})
        result, state = bridge.snapshot(api, {"ses_reopened"}, {}, set(), NOW)
        self.assertEqual([r["id"] for r in result], ["ses_work", "ses_closed", "ses_reopened"])
        self.assertEqual([r["id"] for r in result if "metrics" in r], ["ses_work", "ses_reopened"])
        self.assertEqual(result[1]["closed"], 1)
        self.assertEqual(set(state["metrics"]), {"ses_work", "ses_reopened"})

    def test_work_metrics_reuse_cache_and_invalidate_only_the_affected_session(self):
        a, b = "ses_a", "ses_b"
        work = {sid: session(sid, model={"id": "model", "providerID": "fixture", "variant": "high"}) for sid in (a, b)}
        message = {"id": "msg_a", "type": "assistant", "time": {"created": 100, "completed": 600},
                   "tokens": {"input": 10, "output": 5, "reasoning": 0, "cache": {"read": 3, "write": 2}},
                   "content": [{"text": "never send"}]}

        def messages(query):
            if query.get("cursor"):
                return {"data": [], "cursor": {}}
            return {"data": [message], "cursor": {"next": "tail"}}

        paths = {f"/api/session/{sid}/message": messages for sid in (a, b)}
        api = API({**paths, "/api/model": {"data": [{"id": "model", "providerID": "fixture", "limit": {"context": 100}}]}})
        cache = bridge.update_metrics(api, work, set(), {}, set(), NOW)
        self.assertEqual(cache[a]["context"]["contextTokens"], 20)
        self.assertEqual(cache[a]["context"]["contextLimit"], 100)
        self.assertEqual(cache[a]["duration"]["total"], 500)
        self.assertNotIn("never send", json.dumps(cache))
        api.calls.clear()
        same = bridge.update_metrics(api, work, set(), cache, {("session.renamed", a)}, NOW + 10)
        self.assertEqual(api.calls, [])
        self.assertEqual(same, cache)
        later = bridge.update_metrics(api, work, set(), cache, {("session.step.ended", a)}, NOW + 20)
        self.assertTrue(any(query.get("cursor") == "tail" and query.get("type") == "assistant"
                            for _, _, query in api.calls))
        self.assertFalse(any(b in path for _, path, _ in api.calls))
        self.assertEqual(later[a]["duration"]["total"], 500)

    def test_work_counts_include_running_descendants_and_owned_shells(self):
        root = session("ses_root")
        child = session("ses_child", parentID=root["id"])
        nested = session("ses_nested", parentID=child["id"])
        api = API({})
        result = bridge.counts(api, {root["id"]: root}, {s["id"]: s for s in (root, child, nested)},
                               {child["id"], nested["id"]},
                               {"items": [{"sessionID": nested["id"], "program": "sh", "pid": 42}]})[root["id"]]
        self.assertEqual((result["subagents"], result["subagentsDirect"], result["subagentsNested"]), (2, 1, 1))
        self.assertEqual((result["shells"], result["shellsOwn"], result["shellsInherited"]), (1, 0, 1))

    def test_retained_state_round_trips_without_exposing_response_payloads(self):
        state = {"metrics": {"ses_a": {"duration": {"cursor": "tail", "total": 550}}},
                 "attached": ["ses_a"], "identity": "fixture"}
        packed = bridge.pack_state(state)
        self.assertLess(len(packed), 80001)
        self.assertEqual(bridge.unpack_state(packed), state)


class DelegatedTests(unittest.TestCase):
    def test_a_running_subagent_makes_its_root_session_busy(self):
        sessions = {
            "ses_root": session("ses_root"),
            "ses_mid": session("ses_mid", parentID="ses_root",
                               metadata={"herdr": {"owner": "ses_mid", "category": "work"}}),
            "ses_leaf": session("ses_leaf", parentID="ses_mid"),
        }
        api = API({})
        self.assertEqual(bridge.delegated(api, sessions, {"ses_leaf"}), {"ses_root"})
        self.assertEqual(bridge.delegated(api, sessions, {"ses_mid"}), {"ses_root"})
        self.assertEqual(bridge.delegated(api, sessions, {"ses_root"}), set())
