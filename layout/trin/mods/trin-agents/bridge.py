"""Bounded OpenCode SSE/read-model bridge; run via Herdr exec on the owning machine."""

import base64
from contextlib import contextmanager
from concurrent.futures import ThreadPoolExecutor
import hashlib
import http.client
import json
import math
import os
from pathlib import Path
import re
import sys
import time
from urllib.error import HTTPError
from urllib.parse import quote, urlencode, urlsplit
import urllib.request
import zlib


DAY = 86_400_000
PAGE_SIZE = 50
MAX_PAGES = 40
SESSION_ID = re.compile(r"ses[A-Za-z0-9_-]+")
CATEGORY_ID = re.compile(r"[a-z0-9._-]{1,64}")
METRIC_EVENTS = {
    "session.usage.updated", "session.step.started", "session.step.ended", "session.step.failed",
    "session.compaction.ended", "session.revert.staged", "session.revert.cleared",
    "session.revert.committed", "session.model.selected",
}
SESSION_EVENTS = {
    "session.created", "session.forked", "session.deleted", "session.renamed", "session.moved",
    "session.archived", "session.unarchived", "session.metadata.updated", "session.viewed",
    "session.status", "session.idle", "session.execution.started", "session.execution.succeeded",
    "session.execution.failed", "session.execution.interrupted",
}
SHELL_EVENTS = {
    "shell.created", "shell.exited", "shell.deleted", "session.shell.started",
    "session.shell.ended", "location.shutdown",
}
MODEL_EVENTS = {"model.updated", "provider.updated", "config.updated", "models-dev.refreshed"}


class Unavailable(Exception):
    pass


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


class API:
    def __init__(self, deadline):
        state = Path(os.environ.get("XDG_STATE_HOME", str(Path.home() / ".local/state")))
        info = json.loads((state / "opencode/service.json").read_text())
        self.url = info["url"].rstrip("/")
        self.parsed = urlsplit(self.url)
        if (self.parsed.scheme not in ("http", "https") or not self.parsed.hostname
                or self.parsed.username or self.parsed.password or self.parsed.query or self.parsed.fragment):
            raise Unavailable()
        self.headers = {"Accept": "application/json"}
        if "password" in info:
            token = base64.b64encode(("opencode:" + info["password"]).encode()).decode()
            self.headers["Authorization"] = "Basic " + token
        # Credentials are used only on the registered machine, without proxies or redirects.
        self.opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
        self.deadline = deadline
        health = self.get("/api/info")
        if health.get("pid") != info["pid"]:
            raise Unavailable()
        self.identity = digest([self.url, health["pid"]])

    def request(self, path, *, payload=None, method=None, **query):
        remaining = self.deadline - time.monotonic()
        if remaining <= 0:
            raise Unavailable()
        url = self.url + path + ("?" + urlencode(query) if query else "")
        headers = self.headers.copy()
        if payload is not None:
            headers["Content-Type"] = "application/json"
        request = urllib.request.Request(url, headers=headers, method=method or ("GET" if payload is None else "PATCH"),
                                         data=None if payload is None else json.dumps(payload).encode())
        with self.opener.open(request, timeout=min(2, remaining)) as response:
            data = response.read(4 * 1024 * 1024 + 1)
            if len(data) > 4 * 1024 * 1024:
                raise Unavailable()
            return json.loads(data) if data else None

    def get(self, path, **query):
        return self.request(path, **query)


def digest(data):
    return hashlib.sha256(json.dumps(data, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


class SSE:
    """Incremental framing, including fragmented UTF-8 and multiline data."""
    def __init__(self):
        self.buffer = b""
        self.data = []
        self.size = 0

    def feed(self, chunk):
        self.buffer += chunk
        if len(self.buffer) + self.size > 1024 * 1024:
            raise Unavailable()
        events = []
        while b"\n" in self.buffer:
            line, self.buffer = self.buffer.split(b"\n", 1)
            line = line.rstrip(b"\r")
            if not line:
                if self.data:
                    item = json.loads(b"\n".join(self.data))
                    if isinstance(item, str):
                        item = json.loads(item)
                    if isinstance(item, dict):
                        events.append(item)
                self.data, self.size = [], 0
            elif line.startswith(b"data:"):
                value = line[5:].removeprefix(b" ")
                self.data.append(value)
                self.size += len(value)
        return events


@contextmanager
def subscribe(api):
    url = api.parsed
    cls = http.client.HTTPSConnection if url.scheme == "https" else http.client.HTTPConnection
    connection = cls(url.hostname, url.port, timeout=2)
    try:
        connection.request("GET", url.path.rstrip("/") + "/api/event",
                           headers={**api.headers, "Accept": "text/event-stream"})
        sock = connection.sock
        response = connection.getresponse()
        if sock is None or response.status != 200 or "text/event-stream" not in response.getheader("Content-Type", ""):
            raise Unavailable()
        yield response, sock
    finally:
        connection.close()


def invalidations(events, work_ids):
    # Keep only routing fields. Never return raw event bodies to Herdr.
    result = set()
    for event in events:
        kind = event.get("type")
        data = event.get("data") or event.get("properties") or {}
        sid = data.get("sessionID")
        if kind in SESSION_EVENTS or (kind in METRIC_EVENTS and (sid in work_ids or sid is None)):
            result.add((kind, sid))
        elif work_ids and kind in SHELL_EVENTS | MODEL_EVENTS:
            result.add((kind, None))
    return result


def wait_events(response, sock, end, work_ids):
    parser, events = SSE(), set()
    while (remaining := end - time.monotonic()) > 0:
        sock.settimeout(remaining)
        try:
            chunk = response.read1(65536)
        except TimeoutError:
            break
        if not chunk:
            raise Unavailable()
        observed = invalidations(parser.feed(chunk), work_ids)
        if observed and not events:
            # Coalesce a burst and let the read model apply the event before GET.
            end = min(end, time.monotonic() + 0.15)
        events.update(observed)
        if len(events) >= 1024:
            return {("session.usage.updated", None), ("location.shutdown", None), ("provider.updated", None)}
    return events


def pages(api, path, **query):
    cursor = None
    for _ in range(100):
        page = api.get(path, limit=PAGE_SIZE, **({"cursor": cursor} if cursor else query))
        yield from page["data"]
        next_cursor = (page.get("cursor") or {}).get("next")
        if not next_cursor:
            return
        if next_cursor == cursor:
            raise Unavailable()
        cursor = next_cursor
    raise Unavailable()


def session_path(sid):
    if not SESSION_ID.fullmatch(sid):
        raise Unavailable()
    return "/api/session/" + sid


def category(session):
    # A subagent lives only inside its root session, whatever its metadata says.
    if session["time"].get("archived") is not None or session.get("parentID"):
        return None
    tag = (session.get("metadata") or {}).get("herdr")
    if isinstance(tag, dict) and tag.get("owner") == session["id"]:
        value = tag.get("category")
        if isinstance(value, str) and value.strip():
            return value
    return "work"


def move_session(api, sid, target):
    if not isinstance(target, str) or not CATEGORY_ID.fullmatch(target):
        raise Unavailable()
    path = session_path(sid)
    session = api.get(path)["data"]
    if category(session) is None:
        raise Unavailable()
    metadata = dict(session.get("metadata") or {})
    old = metadata.get("herdr")
    # The update endpoint takes the complete metadata record; preserve all its keys.
    # A copied Herdr annotation belongs to the parent, so do not extend it.
    owned = old if isinstance(old, dict) and old.get("owner") == sid else {}
    metadata["herdr"] = {**owned, "owner": sid, "category": target}
    api.request(path, payload={"metadata": metadata})


def close_session(api, sid, now):
    # Closing hides the row until the session starts new work (time.busy).
    # A finished result also counts as seen, as if the TUI had shown it.
    path = session_path(sid)
    session = api.get(path)["data"]
    current = category(session)
    if current is None:
        raise Unavailable()
    metadata = dict(session.get("metadata") or {})
    old = metadata.get("herdr")
    owned = old if isinstance(old, dict) and old.get("owner") == sid else {}
    metadata["herdr"] = {**owned, "owner": sid, "category": current, "closed": now}
    api.request(path, payload={"metadata": metadata})
    time_ = session.get("time") or {}
    idle = time_.get("idle")
    if isinstance(idle, (int, float)) and idle > (time_.get("viewed") or 0):
        api.request(path + "/view", payload={"idle": idle}, method="POST")


def delegated(api, sessions, active):
    # A plain subagent has no row; its work shows on the nearest listed ancestor.
    result = set()
    for sid in active:
        try:
            session = find_session(api, sessions, sid)
        except (OSError, Unavailable):
            continue
        seen = set()
        while session and not category(session) and session.get("parentID") and len(seen) < 32:
            seen.add(session["id"])
            try:
                session = find_session(api, sessions, session["parentID"])
            except (OSError, Unavailable):
                session = None
        if session and session["id"] != sid and category(session):
            result.add(session["id"])
    return result


def view_session(api, sid):
    # Closing a finished row without a terminal acknowledges its result, the
    # same way opening it in a TUI would; the session itself is untouched.
    path = session_path(sid)
    idle = (api.get(path)["data"].get("time") or {}).get("idle")
    if isinstance(idle, (int, float)):
        api.request(path + "/view", payload={"idle": idle}, method="POST")


def acknowledge_closed(api, sids):
    # Closing a session's tab means its result is seen. A child session (an
    # agent-started one) is never marked viewed by its TUI, so do it here.
    # A tab closed while the session still runs leaves the later result unread.
    if not sids:
        return
    active = api.get("/api/session/active")["data"]
    for sid in sorted(sids):
        if sid in active or not SESSION_ID.fullmatch(sid):
            continue
        try:
            time_ = api.get(session_path(sid))["data"].get("time") or {}
            idle = time_.get("idle")
            if isinstance(idle, (int, float)) and idle > (time_.get("viewed") or 0):
                api.request(session_path(sid) + "/view", payload={"idle": idle}, method="POST")
        except (HTTPError, Unavailable):
            continue


def read_sessions(api, attached, now):
    active = {sid for sid, value in api.get("/api/session/active")["data"].items()
              if value.get("type") == "running"}
    sessions = {}
    for session in pages(api, "/api/session", order="desc"):
        # The server orders by time.updated. Older active/attached sessions
        # enter by explicit ID below, so an idle historic tail is never scanned.
        if session["time"]["updated"] < now - DAY:
            break
        sessions[session["id"]] = session
    for sid in sorted((active | attached) - sessions.keys()):
        find_session(api, sessions, sid)
    return sessions, active


def find_session(api, sessions, sid):
    if sid not in sessions:
        try:
            sessions[sid] = api.get(session_path(sid))["data"]
        except HTTPError as error:
            if error.code != 404:
                raise
            sessions[sid] = None
    return sessions[sid]


def short(value, length=256):
    return re.sub(r"[\x00-\x1f\x7f-\x9f]", " ", value).strip()[:length] if isinstance(value, str) else None


def model_of(value):
    return {k: short(v, 128) for k, v in (value or {}).items() if k in ("id", "providerID", "variant")}


def usage_of(tokens):
    if not isinstance(tokens, dict):
        return None
    cache = tokens.get("cache") or {}
    values = {"input": tokens.get("input"), "output": tokens.get("output"), "reasoning": tokens.get("reasoning"),
              "cacheRead": cache.get("read"), "cacheWrite": cache.get("write")}
    return values if all(isinstance(n, (int, float)) and math.isfinite(n) and n >= 0 for n in values.values()) else None


def context(api, path, session, limits):
    model = model_of(session.get("model"))
    latest, current = {}, {}
    tokens = None
    boundary = (session.get("revert") or {}).get("messageID")
    # Read only the latest few messages (including open assistant steps).
    # Compaction resets context; staged revert skips newer messages.
    cursor = None
    done = False
    for _ in range(4):
        query = {"cursor": cursor} if cursor else {"order": "desc"}
        page = api.get(path, limit=8, **query)
        for message in page["data"]:
            if boundary:
                if message["id"] == boundary:
                    boundary = None
                continue
            if message["type"] == "assistant":
                latest = latest or model_of(message.get("model"))
                if tokens := usage_of(message.get("tokens")):
                    current = model_of(message.get("model"))
                    done = True
                    break
            if message["type"] == "compaction" and message.get("status") == "completed":
                done = True
                break
        cursor = (page.get("cursor") or {}).get("next")
        if done or not cursor:
            break
    if not (latest or model) and not session.get("revert"):
        steps = api.get(path, type="assistant", limit=1, order="desc")["data"]
        latest = model_of(steps[0].get("model")) if steps else {}
    display = model or latest
    current = current or display
    directory = session["location"].get("directory")
    limit = None
    if current.get("id"):
        if directory not in limits:
            query = {"location[directory]": directory} if directory else {}
            try:
                models = api.get("/api/model", **query)["data"]
                limits[directory] = {(m.get("providerID"), m.get("id")): (m.get("limit") or {}).get("context") for m in models}
            except (OSError, Unavailable):
                limits[directory] = {}
        limit = limits[directory].get((current.get("providerID"), current.get("id")))
    return {"modelID": display.get("id"), "providerID": display.get("providerID"), "variant": display.get("variant"),
            "modelFromHistory": not model and bool(latest), "contextTokens": sum(tokens.values()) if tokens else None,
            "contextModelID": current.get("id"), "contextProviderID": current.get("providerID"), "contextLimit": limit}


def advance_duration(api, path, previous):
    # The cursor advances across history once; only unfinished messages can
    # change behind it. An empty tail keeps the last nonempty cursor.
    state = {**previous, "open": dict(previous.get("open", {}))}
    state.setdefault("total", 0)
    state.setdefault("id", "")

    def account(message):
        stamp = message.get("time") or {}
        start, end = stamp.get("created"), stamp.get("completed")
        if not isinstance(start, (int, float)):
            return
        if isinstance(end, (int, float)):
            state["total"] += max(0, end - start)
            state["open"].pop(message["id"], None)
        else:
            state["open"][message["id"]] = start

    for mid in state["open"].copy():
        account(api.get(path + "/" + quote(mid, safe=""))["data"])
    # Catch up on a long history within this call's budget instead of one
    # page per long poll; otherwise an idle session shows no time for minutes.
    for _ in range(MAX_PAGES):
        query = {"cursor": state["cursor"]} if state.get("cursor") else {"order": "asc"}
        page = api.get(path, limit=PAGE_SIZE, type="assistant", **query)
        for message in page["data"]:
            if message["type"] == "assistant" and message["id"] > state["id"]:
                account(message)
                state["id"] = message["id"]
        cursor = (page.get("cursor") or {}).get("next")
        state["cursor"] = cursor or state.get("cursor")
        state["ready"] = len(page["data"]) < PAGE_SIZE or not cursor
        if state["ready"] or time.monotonic() >= api.deadline - 1.5:
            break
    state["open"] = dict(list(state["open"].items())[-4:])
    return state


def update_metrics(api, work, active, cache, events, now):
    dirty = {sid for kind, sid in events if kind in METRIC_EVENTS}
    all_models = any(kind in MODEL_EVENTS for kind, _ in events)
    limits = {}
    result = {}
    for sid, session in work.items():
        old = cache.get(sid, {})
        stamp = session["time"]
        version = digest([session.get("model"), session.get("tokens"), session.get("revert"), stamp.get("idle"),
                          stamp.get("busy"), sid in active])
        if version != old.get("version") or sid in dirty or None in dirty or all_models:
            old = {**old, "version": version, "dirty": True}
        result[sid] = old

    wanted = [sid for sid in work if result[sid].get("dirty") or not result[sid].get("duration", {}).get("ready")]
    wanted.sort(key=lambda sid: (result[sid].get("attempt", 0), sid not in active))
    for sid in wanted[:8]:
        if time.monotonic() >= api.deadline - 0.1:
            break
        item = result[sid]
        item["attempt"] = now
        path = session_path(sid) + "/message"
        try:
            if item.get("dirty"):
                item["context"] = context(api, path, work[sid], limits)
            item["duration"] = advance_duration(api, path, item.get("duration", {}))
            item["dirty"] = False
        except (OSError, ValueError, KeyError, Unavailable):
            # A single slow history must not block the authoritative status list.
            pass
    return result


def shells_for_work(api, cache, events, now):
    if cache and now - cache["at"] < 60000 and not any(kind in SHELL_EVENTS for kind, _ in events):
        return cache
    try:
        directories = sorted({location["directory"] for location in api.get("/api/debug/location")})
        if len(directories) > 64:
            raise Unavailable()
        def at(directory):
            return api.get("/api/shell", **{"location[directory]": directory})["data"]
        items = {}
        with ThreadPoolExecutor(max_workers=6) as pool:
            for batch in pool.map(at, directories):
                for shell in batch:
                    sid = (shell.get("metadata") or {}).get("sessionID")
                    if shell.get("status") == "running" and isinstance(sid, str) and SESSION_ID.fullmatch(sid):
                        command = (shell.get("command") or "").strip()
                        match = re.match(r"([A-Za-z0-9_./+-]+)(?:\s|$)", command)
                        items[shell["id"]] = {"sessionID": sid, "program": Path(match[1]).name[:40] if match else "shell",
                                              "pid": shell.get("pid")}
        if len(items) > 512:
            raise Unavailable()
        return {"at": now, "items": list(items.values())}
    except (OSError, ValueError, KeyError, Unavailable):
        return {**(cache or {"at": 0, "items": []}), "stale": True}


def counts(api, work, sessions, active, shells):
    result = {sid: {"subagents": 0, "subagentsDirect": 0, "subagentDetails": [],
                    "shells": 0, "shellsOwn": 0, "shellDetails": [], "stale": bool(shells.get("stale"))}
              for sid in work}
    if not work:
        return result

    def ancestors(sid):
        visited = set()
        while sid and sid not in visited and len(visited) < 32:
            visited.add(sid)
            try:
                session = find_session(api, sessions, sid)
            except (OSError, Unavailable):
                break
            if not session:
                break
            yield session
            sid = session.get("parentID")

    for sid in sorted(active):
        chain = ancestors(sid)
        child = next(chain, None)
        for ancestor in chain:
            if item := result.get(ancestor["id"]):
                nested = child.get("parentID") != ancestor["id"]
                item["subagents"] += 1
                item["subagentsDirect"] += int(not nested)
                if len(item["subagentDetails"]) < 8:
                    model, usage = model_of(child.get("model")), usage_of(child.get("tokens"))
                    item["subagentDetails"].append({"title": short(child.get("title")), "nested": nested,
                        "modelID": model.get("id"), "variant": model.get("variant"),
                        "totalTokens": sum(usage.values()) if usage else None})
    for shell in shells["items"]:
        sid = shell["sessionID"]
        owner = sessions.get(sid)
        for ancestor in ancestors(sid):
            owner = owner or ancestor
            if item := result.get(ancestor["id"]):
                inherited = sid != ancestor["id"]
                item["shells"] += 1
                item["shellsOwn"] += int(not inherited)
                if len(item["shellDetails"]) < 8:
                    item["shellDetails"].append({"program": shell["program"], "pid": shell["pid"],
                        "ownerTitle": short(owner.get("title")), "inherited": inherited, "ownerActive": sid in active})
    for item in result.values():
        item["subagentsNested"] = item["subagents"] - item["subagentsDirect"]
        item["shellsInherited"] = item["shells"] - item["shellsOwn"]
    return result


def snapshot(api, attached, previous, events, now, notify_categories=frozenset({"work"})):
    end = api.deadline
    sessions, active = read_sessions(api, attached, now)
    visible = {sid: s for sid, s in sessions.items() if s and category(s)}
    work = {sid: s for sid, s in visible.items() if category(s) in notify_categories}
    api.deadline = min(end, time.monotonic() + 1)
    shells = shells_for_work(api, previous.get("shells"), events, now) if work else {"items": []}
    activity = counts(api, work, sessions, active, shells)
    api.deadline = end
    cache = update_metrics(api, work, active, previous.get("metrics", {}), events, now)
    busy = active | delegated(api, sessions, active)
    rows = []
    for sid, session in sessions.items():
        if not session or (sid not in visible and sid not in attached):
            continue
        row = {key: session[key] for key in ("id", "parentID", "outcome") if key in session}
        row.update(title=short(session.get("title")), running=sid in busy,
                   time={k: v for k, v in session["time"].items() if k in ("created", "updated", "busy", "idle", "viewed", "archived")},
                   location={"directory": session["location"].get("directory")})
        tag = category(session)
        if tag:
            row["metadata"] = {"herdr": {"category": tag, "owner": sid}}
            closed = ((session.get("metadata") or {}).get("herdr") or {}).get("closed")
            if isinstance(closed, (int, float)) and not isinstance(closed, bool):
                row["metadata"]["herdr"]["closed"] = closed
        if sid in work:
            saved = cache[sid]
            duration = saved.get("duration", {})
            usage = usage_of(session.get("tokens"))
            live_start = duration.get("open", {}).get(duration.get("id")) if sid in active else None
            model = model_of(session.get("model"))
            meta = saved.get("context") or {"modelID": model.get("id"), "providerID": model.get("providerID"),
                                            "variant": model.get("variant")}
            row["metrics"] = {"activity": activity[sid], "meta": {
                **meta, "usage": usage, "totalTokens": sum(usage.values()) if usage else None,
                "durationReady": bool(duration.get("ready")),
                "durationMs": duration.get("total", 0) + (max(0, now - live_start) if live_start is not None else 0),
                "stale": bool(saved.get("dirty")),
            }}
        rows.append(row)
    return rows, {"metrics": cache, "shells": shells if work else None}


def follow(api, request, started):
    previous = request.get("state") or {}
    same_service = previous.get("identity") == api.identity
    attached = set(request.get("attached", []))
    notify_categories = sorted({value for value in request.get("notifyCategories", ["work"])
                                if isinstance(value, str) and CATEGORY_ID.fullmatch(value)})
    work_ids = set(previous.get("metrics", {}))
    if same_service:
        acknowledge_closed(api, set(previous.get("attached", [])) - attached)
    events = set()
    with subscribe(api) as (response, sock):
        if (same_service and previous.get("attached") == sorted(attached)
                and previous.get("notifyCategories") == notify_categories):
            events = wait_events(response, sock, started + 15, work_ids)
        rows, state = snapshot(api, attached, previous if same_service else {}, events,
                               int(time.time() * 1000), frozenset(notify_categories))
    return {"ok": True, "sessions": rows, "paths": real_paths(rows, request.get("folders", [])),
            "state": {**state, "identity": api.identity, "attached": sorted(attached), "notifyCategories": notify_categories}}


def real_paths(rows, folders):
    # Projects and OpenCode can spell one folder differently (/home vs a
    # symlinked /mnt/data path). Resolve both on the machine that owns them.
    paths = {row["location"]["directory"] for row in rows if isinstance(row["location"].get("directory"), str)}
    paths.update(folder for folder in folders[:256] if isinstance(folder, str))
    result = {}
    for path in paths:
        try:
            real = os.path.realpath(path)
        except (OSError, ValueError):
            continue
        if real != path:
            result[path] = real
    return result


def pack_state(state):
    # exec has an aggregate OS argument limit as well as a per-string limit.
    # Keep recent metric checkpoints first when an unusually busy host hits it.
    while True:
        buffer = json.dumps(state, separators=(",", ":")).encode()
        compressed = zlib.compress(buffer)
        if len(compressed) <= 60_000 and len(buffer) <= 2_000_000:
            return base64.b64encode(compressed).decode()
        cache = state["metrics"]
        if not cache:
            return None
        batch = sorted(cache, key=lambda sid: cache[sid].get("attempt", 0))[:max(1, len(cache) // 4)]
        for sid in batch:
            del cache[sid]


def unpack_state(encoded):
    inflater = zlib.decompressobj()
    data = inflater.decompress(base64.b64decode(encoded, validate=True), 2_000_001)
    if not inflater.eof or len(data) > 2_000_000:
        raise Unavailable()
    return json.loads(data)


def main():
    try:
        started = time.monotonic()
        request = json.loads("".join(sys.argv[1:]))
        api = API(started + 19)
        if request.get("action") == "move":
            move_session(api, request["sessionID"], request["category"])
            result = {"ok": True}
        elif request.get("action") == "close":
            close_session(api, request["sessionID"], int(time.time() * 1000))
            result = {"ok": True}
        elif request.get("action") == "view":
            view_session(api, request["sessionID"])
            result = {"ok": True}
        else:
            if request.get("state"):
                request["state"] = unpack_state(request["state"])
            result = follow(api, request, started)
            result["state"] = pack_state(result["state"])
    except Exception:
        # Never send exception text, registration details, auth, or raw bodies.
        result = {"ok": False}
    print(json.dumps(result, ensure_ascii=False, separators=(",", ":")))


if __name__ == "__main__":
    main()
