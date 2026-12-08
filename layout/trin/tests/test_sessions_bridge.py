"""Offline fixtures for the OpenCode read model, event lease and category PATCH."""
from contextlib import contextmanager
import importlib.util
import json
from pathlib import Path
import time
import unittest
from unittest.mock import patch


SPEC = importlib.util.spec_from_file_location(
    "sessions_bridge", Path(__file__).parents[1] / "mods/trin-agents/bridge.py",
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

    def test_patch_replaces_full_metadata_and_preserves_other_keys(self):
        s = session("ses_a", metadata={"extension": {"keep": True},
                    "herdr": {"owner": "ses_a", "category": "work", "extra": 7}})
        path = "/api/session/ses_a"
        api = API({path: {"data": s}})
        bridge.move_session(api, "ses_a", "custom-id_1.prod")
        self.assertEqual(api.calls, [
            ("GET", path, {}), ("PATCH", path, {"metadata": {"extension": {"keep": True},
             "herdr": {"owner": "ses_a", "category": "custom-id_1.prod", "extra": 7}}}),
        ])
        self.assertEqual(s["metadata"]["herdr"]["category"], "work")
        for invalid in (None, "", "Uppercase", "a" * 65, "x/y", "x\n"):
            with self.assertRaises(bridge.Unavailable):
                bridge.move_session(api, "ses_a", invalid)
        self.assertEqual(len(api.calls), 2)

    def test_follow_collects_metrics_only_for_the_current_notify_list(self):
        def tagged(sid, category):
            return session(sid, metadata={"herdr": {"owner": sid, "category": category}})

        rows = [tagged("ses_work", "work"), tagged("ses_custom", "custom"), tagged("ses_quiet", "quiet")]
        api = API({"/api/session": {"data": rows}, "/api/session/active": {"data": {}}, "/api/debug/location": [],
                   "/api/session/ses_custom/message": {"data": []}, "/api/session/ses_quiet/message": {"data": []}})

        @contextmanager
        def subscribe(_):
            yield None, None

        with (patch.object(bridge, "subscribe", subscribe),
              patch.object(bridge.time, "time", return_value=NOW / 1000),
              patch.object(bridge, "wait_events", side_effect=AssertionError("changed notify list should read immediately"))):
            first = bridge.follow(api, {"notifyCategories": ["custom"]}, time.monotonic())
            self.assertEqual([r["id"] for r in first["sessions"] if "metrics" in r], ["ses_custom"])
            self.assertEqual({path for _, path, _ in api.calls if path.endswith("/message")}, {"/api/session/ses_custom/message"})
            api.calls.clear()
            second = bridge.follow(api, {"state": first["state"], "notifyCategories": ["quiet"]}, time.monotonic())
            self.assertEqual([r["id"] for r in second["sessions"] if "metrics" in r], ["ses_quiet"])
            self.assertEqual(set(second["state"]["metrics"]), {"ses_quiet"})
            self.assertEqual({path for _, path, _ in api.calls if path.endswith("/message")}, {"/api/session/ses_quiet/message"})

    def test_quiet_only_snapshots_do_not_read_history_models_or_shells(self):
        quiet = session("ses_quiet", parentID="ses_parent",
                        metadata={"herdr": {"owner": "ses_quiet", "category": "background"}, "secret": "not output"})
        inherited = session("ses_child", parentID="ses_quiet", metadata=quiet["metadata"])
        archived = session("ses_archive", time={"updated": NOW, "archived": NOW})
        api = API({"/api/session": {"data": [quiet, inherited, archived]}, "/api/session/active": {"data": {}}})
        rows, state = bridge.snapshot(api, set(), {}, set(), NOW)
        self.assertEqual([row["id"] for row in rows], ["ses_quiet"])
        self.assertNotIn("metrics", rows[0])
        self.assertNotIn("secret", json.dumps(rows))
        self.assertEqual(state, {"metrics": {}, "shells": None})
        self.assertEqual([path for _, path, _ in api.calls], ["/api/session/active", "/api/session"])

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


class CloseTests(unittest.TestCase):
    def test_closing_a_finished_tab_marks_it_viewed_but_not_a_running_or_seen_one(self):
        api = API({
            "/api/session/active": {"data": {"ses_run": {"type": "running"}}},
            "/api/session/ses_done": {"data": session("ses_done", time={"idle": 50, "viewed": 10})},
            "/api/session/ses_seen": {"data": session("ses_seen", time={"idle": 50, "viewed": 50})},
        })
        bridge.acknowledge_closed(api, {"ses_done", "ses_seen", "ses_run"})
        self.assertEqual([c for c in api.calls if c[0] == "POST"],
                         [("POST", "/api/session/ses_done/view", {"idle": 50})])

    def test_follow_acknowledges_only_sessions_that_lost_their_tab(self):
        api = API({"/api/session": {"data": [session("ses_a"), session("ses_b")]},
                   "/api/session/active": {"data": {}}, "/api/debug/location": [],
                   "/api/session/ses_a/message": {"data": []}, "/api/session/ses_b/message": {"data": []}})
        seen = []

        @contextmanager
        def subscribe(_):
            yield None, None

        with (patch.object(bridge, "subscribe", subscribe),
              patch.object(bridge.time, "time", return_value=NOW / 1000),
              patch.object(bridge, "acknowledge_closed", lambda _api, sids: seen.append(sids))):
            first = bridge.follow(api, {"attached": ["ses_a", "ses_b"]}, 0)
            bridge.follow(api, {"state": first["state"], "attached": ["ses_b"]}, 0)
        self.assertEqual(seen, [{"ses_a"}])


class ExplicitCloseTests(unittest.TestCase):
    def test_close_marks_the_session_closed_and_its_result_seen(self):
        path = "/api/session/ses_a"
        api = API({path: {"data": session("ses_a", time={"idle": 50, "viewed": 10},
                                         metadata={"other": 1, "herdr": {"owner": "ses_parent", "category": "x"}})}})
        bridge.close_session(api, "ses_a", 99)
        self.assertEqual(api.calls[1:], [
            ("PATCH", path, {"metadata": {"other": 1, "herdr": {"owner": "ses_a", "category": "work", "closed": 99}}}),
            ("POST", path + "/view", {"idle": 50}),
        ])
        child = "/api/session/ses_child"
        api = API({child: {"data": session("ses_child", parentID="ses_a")}})
        with self.assertRaises(bridge.Unavailable):
            bridge.close_session(api, "ses_child", 99)

    def test_a_running_plain_subagent_makes_its_nearest_listed_ancestor_busy(self):
        sessions = {
            "ses_root": session("ses_root"),
            "ses_mid": session("ses_mid", parentID="ses_root"),
            "ses_leaf": session("ses_leaf", parentID="ses_mid"),
            "ses_own": session("ses_own", parentID="ses_root",
                               metadata={"herdr": {"owner": "ses_own", "category": "work"}}),
            "ses_owns_child": session("ses_owns_child", parentID="ses_own"),
        }
        api = API({})
        self.assertEqual(bridge.delegated(api, sessions, {"ses_leaf"}), {"ses_root"})
        self.assertEqual(bridge.delegated(api, sessions, {"ses_owns_child"}), {"ses_own"})
        self.assertEqual(bridge.delegated(api, sessions, {"ses_own"}), set())
