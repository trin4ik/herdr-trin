import importlib.util
import json
import os
from pathlib import Path
import socketserver
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch


SCRIPT = Path(__file__).resolve().parents[1] / "mods/trin-projects/coredoc.py"
spec = importlib.util.spec_from_file_location("coredoc", SCRIPT)
coredoc = importlib.util.module_from_spec(spec)
spec.loader.exec_module(coredoc)


class Handler(socketserver.StreamRequestHandler):
    def handle(self):
        try:
            for line in self.rfile:
                request = json.loads(line)
                reply, messages = self.server.handler(request["method"], request["params"])
                for message in [{"jsonrpc": "2.0", "id": request["id"], **reply}, *messages]:
                    self.wfile.write(json.dumps(message).encode() + b"\n")
        except ConnectionError:
            pass


class CoreDocTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="doc-", dir=os.environ.get("TRIN_TEST_TMP"))
        self.addCleanup(self.temp.cleanup)
        self.socket = str(Path(self.temp.name) / "s")
        self.server = socketserver.ThreadingUnixStreamServer(self.socket, Handler)
        self.addCleanup(self.server.server_close)
        self.thread = threading.Thread(target=self.server.serve_forever, kwargs={"poll_interval": 0.001})
        self.thread.start()
        self.addCleanup(self.thread.join, 1)
        self.addCleanup(self.server.shutdown)
        self.env = patch.dict(os.environ, {"HC_SOCKET": self.socket})
        self.env.start()
        self.addCleanup(self.env.stop)

    def bridge(self, **request):
        return json.loads(subprocess.check_output(
            [sys.executable, "-B", str(SCRIPT), json.dumps(request)], timeout=3,
        ))

    def test_read_write_and_conflict(self):
        seen = []

        def handler(method, params):
            seen.append((method, params))
            if method == "doc.get":
                return {"result": {"value": {"name": "тест"}, "version": 2}}, []
            if params["version"] == 2:
                return {"result": {"version": 3}}, []
            return {"error": {"code": -32000, "message": "stale", "data": {"kind": "conflict"}}}, []

        self.server.handler = handler
        self.assertEqual(self.bridge(op="get", name="trin.fixture")["result"], {"value": {"name": "тест"}, "version": 2})
        self.assertEqual(self.bridge(op="set", name="trin.fixture", value=None, version=2)["result"], {"version": 3})
        self.assertEqual(self.bridge(op="set", name="trin.fixture", value={}, version=1)["kind"], "conflict")
        self.assertFalse(self.bridge(op="set", name="herdr-app", value={}, version=1)["ok"])
        self.assertEqual(seen, [
            ("doc.get", {"name": "trin.fixture"}),
            ("doc.set", {"name": "trin.fixture", "value": None, "version": 2}),
            ("doc.set", {"name": "trin.fixture", "value": {}, "version": 1}),
        ])

    def test_subscribes_before_read_and_filters_old_core_events(self):
        for filtered in (False, True):
            calls = []

            def event(name, machine=None):
                return {"method": "event", "params": {"type": "doc", "machine": machine, "data": {"name": name, "version": 2}}}

            def handler(method, params):
                calls.append((method, params))
                if method == "events.subscribe":
                    return {"result": {"seq": 1, "terminals": []}}, [
                        event("other"), event("trin.fixture", "different-core"), event("trin.fixture"),
                    ]
                version = len(calls) - 1
                return {"result": {"value": {"revision": version}, "version": version}}, []

            self.server.handler = handler
            with self.subTest(filtered=filtered), coredoc.Core() as core:
                self.assertEqual(coredoc.watch(core, "trin.fixture", 1, filtered, 1),
                                 {"value": {"revision": 2}, "version": 2})
                self.assertEqual(calls, [
                    ("events.subscribe", {"docs": ["trin.fixture"]} if filtered else {}),
                    ("doc.get", {"name": "trin.fixture"}),
                    ("doc.get", {"name": "trin.fixture"}),
                ])

    def test_missed_event_refetches_and_unchanged_watch_is_empty(self):
        versions = iter([1, 2, 2])

        def handler(method, _):
            if method == "events.subscribe":
                return {"result": {}}, [{"method": "missed", "params": {"seq": 15}}]
            return {"result": {"value": None, "version": next(versions)}}, []

        self.server.handler = handler
        with coredoc.Core() as core:
            self.assertEqual(coredoc.watch(core, "trin.fixture", 1, False, 1), {"value": None, "version": 2})
            self.assertIsNone(coredoc.watch(core, "trin.fixture", 2, False, 0))

    def test_only_lock_owner_can_release_and_expired_lock_can_be_recovered(self):
        doc = {"value": None, "version": 0}

        def handler(method, params):
            if method == "doc.get":
                return {"result": doc.copy()}, []
            self.assertEqual(params["version"], doc["version"])
            doc.update(value=params["value"], version=doc["version"] + 1)
            return {"result": {"version": doc["version"]}}, []

        self.server.handler = handler
        with coredoc.Core() as core, patch.object(coredoc.time, "time", return_value=1):
            request = dict(name="trin.fixture", op="lock", token="one")
            self.assertTrue(coredoc.execute(core, request))
            self.assertFalse(coredoc.execute(core, {**request, "token": "two"}))
            self.assertFalse(coredoc.execute(core, {**request, "op": "unlock", "token": "two"}))
        with coredoc.Core() as core, patch.object(coredoc.time, "time", return_value=122):
            self.assertTrue(coredoc.execute(core, {**request, "token": "two"}))
            self.assertFalse(coredoc.execute(core, {**request, "op": "unlock"}))
            self.assertTrue(coredoc.execute(core, {**request, "op": "unlock", "token": "two"}))
            self.assertIsNone(doc["value"])

    def test_large_document_upload_preserves_utf8_and_cleans_the_staging_file(self):
        value = "界" * 300000

        def handler(method, params):
            self.assertEqual(method, "doc.set")
            self.assertEqual(params["value"], value)
            return {"result": {"version": 1}}, []

        self.server.handler = handler
        with patch.object(coredoc.tempfile, "tempdir", self.temp.name):
            name = coredoc.handle(["upload-start"])
            path = coredoc.upload_path(name)
            self.assertEqual(path.stat().st_mode & 0o777, 0o600)
            request = json.dumps(dict(op="set", name="trin.fixture", version=0, value=value), ensure_ascii=False)
            for offset in range(0, len(request), 32000):
                coredoc.handle(["upload-part", name, request[offset:offset + 32000]])
            self.assertEqual(coredoc.handle(["upload-finish", name]), {"version": 1})
            self.assertFalse(path.exists())
