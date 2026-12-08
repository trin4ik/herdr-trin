"""JSON-RPC document transport, run by Herdr on the document's own machine."""
import json
import os
from pathlib import Path
import re
import socket
import sys
import tempfile
import time


def socket_path():
    explicit = os.environ.get("HC_SOCKET") or os.environ.get("HC_TERMINAL_SOCKET")
    if explicit:
        return explicit
    config = Path(os.environ.get("XDG_CONFIG_HOME") or Path.home() / ".config") / "herdr-core/config.toml"
    try:
        import tomllib
    except ImportError:
        tomllib = None
    if config.is_file():
        text = config.read_text()
        if tomllib:
            override = tomllib.loads(text).get("socket")
        else:
            # Python 3.9: support the usual quoted, top-level hc setting.
            top = re.split(r"^\s*\[", text, maxsplit=1, flags=re.M)[0]
            match = re.search(r"""^\s*socket\s*=\s*("[^"]+"|'[^']+')""", top, flags=re.M)
            override = match[1][1:-1] if match else None
        if override:
            return override
    session = os.environ.get("HC_SESSION") or "default"
    runtime = os.environ.get("XDG_RUNTIME_DIR")
    standard = Path(f"/run/user/{os.getuid()}")
    if runtime or standard.is_dir():
        return Path(runtime or standard) / "herdr-core" / f"{session}.sock"
    state = Path(os.environ.get("XDG_STATE_HOME") or Path.home() / ".local/state")
    return state / "herdr-core" / session / f"{session}.sock"


class RpcError(Exception):
    def __init__(self, error):
        super().__init__(error.get("message", "Core RPC error"))
        self.kind = (error.get("data") or {}).get("kind")


class Core:
    def __enter__(self):
        self.sock = socket.socket(socket.AF_UNIX)
        self.sock.settimeout(3)
        try:
            self.sock.connect(str(socket_path()))
            self.input = self.sock.makefile("rb")
        except BaseException:
            self.sock.close()
            raise
        self.request_id = 0
        return self

    def __exit__(self, *_):
        self.input.close()
        self.sock.close()

    def receive(self):
        line = self.input.readline(16 * 1024 * 1024)
        if not line.endswith(b"\n"):
            raise OSError("Incomplete core response")
        return json.loads(line)

    def call(self, method, **params):
        self.request_id += 1
        request = dict(jsonrpc="2.0", id=self.request_id, method=method, params=params)
        self.sock.sendall(json.dumps(request, ensure_ascii=False).encode() + b"\n")
        reply = self.receive()
        if reply.get("id") != self.request_id:
            raise ValueError("Unexpected core response ID")
        if "error" in reply:
            raise RpcError(reply["error"])
        return reply["result"]


def watch(core, name, version, filtered, seconds):
    # Plain subscriptions have their own socket. Subscribe before reading so
    # writes between the initial read and the subscription can't be lost.
    with Core() as events:
        events.call("events.subscribe", **({"docs": [name]} if filtered else {}))
        current = core.call("doc.get", name=name)
        deadline = time.monotonic() + min(seconds, 15)
        while current["version"] == version:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                break
            events.sock.settimeout(remaining)
            try:
                event = events.receive()
            except socket.timeout:
                break
            params = event.get("params") or {}
            if event.get("method") == "missed" or (
                event.get("method") == "event" and params.get("type") == "doc"
                and not params.get("machine") and (params.get("data") or {}).get("name") == name
            ):
                current = core.call("doc.get", name=name)
        return current if current["version"] != version else None


def execute(core, request):
    op, name = request["op"], request["name"]
    if op == "identify":
        info = core.call("server.status")
        # Core 0.1.16 sends doc events only to unfiltered subscribers.
        schema = core.call("rpc.discover")
        return {
            "core": info["core"]["id"], "home": str(Path.home()),
            "filtered": any(p["name"] == "docs" for m in schema["methods"]
                            if m["name"] == "events.subscribe" for p in m["params"]),
        }
    if op == "get":
        return core.call("doc.get", name=name)
    if op == "set":
        return core.call("doc.set", name=name, value=request["value"], version=request["version"])
    if op == "watch":
        return watch(core, name, request["version"], request["filtered"], request.get("seconds", 15))
    if op in ("lock", "unlock"):
        # Compare expirations on the core's own clock, not the two clients'.
        current = core.call("doc.get", name=name)
        held = current["value"]
        if op == "lock":
            if held and held["until"] > time.time():
                return False
            value = {"token": request["token"], "until": time.time() + 120}
        else:
            if not held or held["token"] != request["token"]:
                return False
            value = None
        core.call("doc.set", name=name, value=value, version=current["version"])
        return True
    raise ValueError("Unknown document operation")


def upload_path(name):
    if not re.fullmatch(r"trin-coredoc-[a-z0-9_]{8}", name):
        raise ValueError("Invalid upload ID")
    return Path(tempfile.gettempdir()) / name


def handle(args):
    # macOS exec has a 256 KiB argv budget; stage larger requests in a
    # mode-0600 file only for the duration of a document write.
    if args[0] == "upload-start":
        fd, path = tempfile.mkstemp(prefix="trin-coredoc-")
        os.close(fd)
        return Path(path).name
    if args[0] == "upload-part":
        path = upload_path(args[1])
        with os.fdopen(os.open(path, os.O_WRONLY | os.O_APPEND | os.O_NOFOLLOW), "ab") as file:
            data = "".join(args[2:]).encode()
            if os.fstat(file.fileno()).st_size + len(data) > 1100000:
                raise ValueError("Document exceeds the core size limit")
            file.write(data)
        return None
    if args[0] == "upload-delete":
        upload_path(args[1]).unlink(missing_ok=True)
        return None
    if args[0] == "upload-finish":
        path = upload_path(args[1])
        try:
            with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW), "rb") as file:
                request = json.loads(file.read(1100001))
        finally:
            path.unlink(missing_ok=True)
    else:
        request = json.loads("".join(args))
    if request["name"] == "herdr-app" and request["op"] not in ("get", "watch"):
        raise ValueError("The native layout document is read-only")
    with Core() as core:
        return execute(core, request)


def main():
    try:
        result = handle(sys.argv[1:])
        reply = {"ok": True, "result": result}
    except (RpcError, ValueError, KeyError, OSError) as error:
        reply = {"ok": False, "kind": getattr(error, "kind", None), "message": str(error)}
    print(json.dumps(reply, ensure_ascii=False))


if __name__ == "__main__":
    main()
