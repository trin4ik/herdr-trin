"""Read-only OpenCode V2 task snapshot. Run locally or over Herdr exec(on=...)."""

import base64
import concurrent.futures
import copy
import json
import hashlib
import math
import os
from pathlib import Path
import re
import sys
import time
import urllib.parse
import urllib.request
import urllib.error


RECENT_SESSION_LIMIT = 50
RECENT_SESSION_WINDOW_MS = 60 * 60 * 1000
ARCHIVE_WINDOW_MS = 24 * RECENT_SESSION_WINDOW_MS
ARCHIVE_LIMIT_RETRY_SECONDS = 15


class Unavailable(Exception):
    pass


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


class API:
    def __init__(self):
        # This is OpenCode's documented service discovery contract. Credentials
        # stay on the owning machine; neither the registration nor auth is output.
        state = Path(os.environ.get("XDG_STATE_HOME", str(Path.home() / ".local/state")))
        info = json.loads((state / "opencode/service.json").read_text())
        self.url = info["url"].rstrip("/")
        parsed = urllib.parse.urlsplit(self.url)
        if parsed.scheme not in ("http", "https") or parsed.username or parsed.password:
            raise Unavailable()
        self.headers = {"Accept": "application/json"}
        # build_opener installs HTTPSHandler (and loads the CA store) even for
        # HTTP. Construct only the handlers this service actually needs, once.
        # The shared opener is stateless between requests, including pool reads.
        self.opener = urllib.request.OpenerDirector()
        for handler in (urllib.request.UnknownHandler(), urllib.request.HTTPHandler(),
                        urllib.request.HTTPDefaultErrorHandler(), NoRedirect(),
                        urllib.request.HTTPErrorProcessor()):
            self.opener.add_handler(handler)
        if parsed.scheme == "https":
            self.opener.add_handler(urllib.request.HTTPSHandler())
        if "password" in info:
            token = base64.b64encode(("opencode:" + info["password"]).encode()).decode()
            self.headers["Authorization"] = "Basic " + token
        self.deadline = time.monotonic() + 18
        health = self.get("/api/info")
        if health.get("pid") != info["pid"]:
            raise Unavailable()
        self.identity = hashlib.sha256((self.url + str(health.get("pid"))).encode()).hexdigest()

    def get(self, path, **query):
        remaining = self.deadline - time.monotonic()
        if remaining <= 0:
            raise Unavailable()
        url = self.url + path
        if query:
            url += "?" + urllib.parse.urlencode(query)
        request = urllib.request.Request(url, headers=self.headers, method="GET")
        # Never send local service credentials through a proxy or a redirect.
        with self.opener.open(request, timeout=min(2, remaining)) as response:
            raw = response.read(4 * 1024 * 1024 + 1)
            if len(raw) > 4 * 1024 * 1024:
                raise Unavailable()
            return json.loads(raw)


def title_of(title):
    return re.sub(r"^(?:OC|OpenCode)\s*\|\s*", "", title or "").strip()


def program_of(command):
    # Only a program name is returned, never complete arguments/env assignments
    # (they can contain credentials). This is a tooltip, not a command log.
    match = re.match(r"^\s*([A-Za-z0-9_./+-]+)(?:\s|$)", command or "")
    return Path(match[1]).name[:40] if match else "shell"


def token_total(usage):
    if not isinstance(usage, dict):
        return None
    cache = usage.get("cache") or {}
    values = [usage.get("input"), usage.get("output"), usage.get("reasoning"), cache.get("read"), cache.get("write")]
    if any(not isinstance(n, (int, float)) or not math.isfinite(n) or n < 0 for n in values):
        return None
    return sum(values)


def scan_duration(api, session_id, previous=None, running=False, now=None):
    """Incremental sum of assistant-step durations, never session age.

    Only compact accounting state crosses machines, not prompts or responses.
    A bounded historical scan continues on later polls; do not display its
    partial total as the whole session's time.
    """
    now = int(time.time() * 1000) if now is None else now
    state = copy.deepcopy(previous) if previous and previous.get("sessionID") == session_id else {
        "sessionID": session_id, "totalMs": 0, "lastID": "", "cursor": None,
        "pending": {}, "ready": False,
    }
    path = "/api/session/" + urllib.parse.quote(session_id, safe="") + "/message"

    def account(message):
        stamp = message.get("time") or {}
        start, end = stamp.get("created"), stamp.get("completed")
        if not isinstance(start, (int, float)):
            return
        if isinstance(end, (int, float)) and end >= start:
            state["totalMs"] += end - start
            state["pending"].pop(message["id"], None)
        else:
            state["pending"][message["id"]] = start

    # Revisit open steps: the timeline cursor cannot observe an update to an
    # earlier message. Keeping these IDs prevents lost time and double counting.
    for message_id in list(state["pending"])[-4:]:
        account(api.get(path + "/" + urllib.parse.quote(message_id, safe=""))["data"])
    for _ in range(2):
        if getattr(api, "deadline", float("inf")) - time.monotonic() < 3:
            break
        query = {"type": "assistant", "limit": "40"}
        if state["cursor"]:
            query["cursor"] = state["cursor"]
        else:
            query["order"] = "asc"
        page = api.get(path, **query)
        messages = page["data"]
        for message in messages:
            if message["id"] <= state["lastID"]:
                continue
            if message.get("type") == "assistant":
                account(message)
            state["lastID"] = message["id"]
        cursor = (page.get("cursor") or {}).get("next")
        if cursor:
            state["cursor"] = cursor
        state["ready"] = len(messages) < 40
        if state["ready"]:
            break
        if not cursor:
            raise Unavailable()
    # Only the current open step can accrue live time. Interrupted historical
    # steps without a completion timestamp must not turn into day-long timers.
    live_start = state["pending"].get(state["lastID"]) if running and state["ready"] else None
    elapsed = state["totalMs"] + (max(0, now - live_start) if live_start is not None else 0)
    return {
        "durationState": state, "durationReady": state["ready"],
        "durationMs": elapsed if state["ready"] else None,
        "durationAt": now if live_start is not None else 0, "durationRunning": live_start is not None,
    }


def read_model(value):
    if not isinstance(value, dict) or not isinstance(value.get("id"), str) or not value["id"].strip():
        return None
    return {key: value[key] for key in ("id", "providerID", "variant") if isinstance(value.get(key), str)}


def listed_model(model, remembered=None):
    display = model or remembered or {}
    return {"modelID": display.get("id"), "providerID": display.get("providerID"),
            "variant": display.get("variant"), "modelFromHistory": not model and bool(remembered)}


def last_assistant_model(api, session_id):
    path = "/api/session/" + urllib.parse.quote(session_id, safe="") + "/message"
    try:
        steps = api.get(path, type="assistant", limit="1", order="desc")["data"]
        return read_model(steps[0].get("model")) if steps else None
    except Exception:
        return None


def context_message(api, session, latest_model=None):
    """Find context usage and remember the nearest assistant model in the same read."""
    path = "/api/session/" + urllib.parse.quote(session["id"], safe="") + "/message"
    boundary = (session.get("revert") or {}).get("messageID")
    before_boundary = not boundary
    cursor = None
    # Usually just the open assistant + user + previous assistant are needed.
    # The API has no metadata-only projection; retain the same 120-message bound
    # for revert/compaction, but do not fetch 40 bulky messages in the common case.
    for _ in range(30):
        query = {"limit": "4"}
        if cursor:
            query["cursor"] = cursor
        else:
            query["order"] = "desc"
        page = api.get(path, **query)
        for message in page["data"]:
            if not before_boundary:
                if message["id"] == boundary:
                    before_boundary = True
                continue
            if message.get("type") == "compaction" and message.get("status") == "completed":
                return None
            if message.get("type") == "assistant":
                if latest_model is not None and not latest_model:
                    latest_model.update(read_model(message.get("model")) or {})
                if message.get("tokens") is not None:
                    return message
        if len(page["data"]) < 4:
            return None
        cursor = (page.get("cursor") or {}).get("next")
        if not cursor:
            break
    raise Unavailable()


def context_limit(api, session, model, cache):
    # Model limits can differ by location/provider configuration. Only export
    # the numeric limit, never model settings, headers or credentials.
    if not model.get("id"):
        return None
    directory = (session.get("location") or {}).get("directory")
    if directory not in cache:
        try:
            query = {"location[directory]": directory} if directory else {}
            items = api.get("/api/model", **query)["data"]
            cache[directory] = {(m.get("providerID"), m.get("id")): (m.get("limit") or {}).get("context") for m in items}
        except Exception:
            cache[directory] = None
    if cache[directory] is None:
        raise Unavailable()
    value = cache[directory].get((model.get("providerID"), model.get("id")))
    return value if isinstance(value, (int, float)) and math.isfinite(value) and value > 0 else None


def session_metrics(api, session, target, running, model_cache=None):
    model = read_model(session.get("model")) or {}
    latest_model = {}
    result = {"totalTokens": token_total(session.get("tokens"))}
    # Validated scalar buckets only: no prompts or message content cross the
    # bridge. Keep cache reads/writes and reasoning separate so sums reconcile.
    if result["totalTokens"] is not None:
        usage = session["tokens"]
        result["usage"] = {"input": usage["input"], "output": usage["output"], "reasoning": usage["reasoning"],
                           "cacheRead": usage["cache"]["read"], "cacheWrite": usage["cache"]["write"]}
    context_model = model
    version = hashlib.sha256(json.dumps([session.get("time"), session.get("tokens"),
        session.get("revert"), model, running], sort_keys=True).encode()).hexdigest()
    cached = target.get("metricsCache") or {}
    reusable = (cached.get("sessionID") == session["id"] and cached.get("version") == version
                 and (model or "latestModel" in cached)
                 and 0 <= time.time() - cached.get("at", 0) < 30
                and session["id"] not in getattr(api, "dirty_sessions", set()))
    try:
        if reusable and "contextTokens" in cached:
            result["contextTokens"] = cached["contextTokens"]
            context_model = read_model(cached.get("contextModel")) or model
            latest_model.update(read_model(cached.get("latestModel")) or {})
        else:
            message = context_message(api, session, None if model else latest_model)
            result["contextTokens"] = token_total(message["tokens"]) if message else None
            if message:
                context_model = read_model(message.get("model")) or model
            elif not model and not latest_model and not session.get("revert"):
                # Compaction resets context usage, not the last used model.
                latest_model.update(last_assistant_model(api, session["id"]) or {})
    except Exception:
        result["contextError"] = "Current context usage is temporarily unavailable"
    result.update(listed_model(model, latest_model))
    result["contextModelID"] = context_model.get("id")
    result["contextProviderID"] = context_model.get("providerID")
    try:
        result["contextLimit"] = context_limit(api, session, context_model, model_cache if model_cache is not None else {})
    except Unavailable:
        result["contextLimit"] = None
        result["contextLimitUnavailable"] = True
    previous = target.get("durationState")
    try:
        if reusable and not running and previous and previous.get("ready") and not previous.get("pending"):
            result.update(durationState=previous, durationReady=True, durationMs=previous["totalMs"],
                          durationAt=0, durationRunning=False)
        else:
            result.update(scan_duration(api, session["id"], previous, running))
    except Exception:
        # Keep task polling independent of history/metadata availability.
        result["durationError"] = "Session timing history is temporarily unavailable"
        if previous and previous.get("sessionID") == session["id"]:
            result["durationState"] = previous
    if "contextError" not in result and "durationError" not in result:
        result["metricsCache"] = {"sessionID": session["id"], "version": version,
            "at": cached["at"] if reusable else time.time(),
            "contextTokens": result.get("contextTokens"),
            "contextModel": context_model, "latestModel": latest_model}
    return result


def match_session(api, target, cache=None):
    probe = target.get("resumeProbe")
    sid = target.get("sessionID") or (probe.get("id") if probe else None)
    if sid:
        item = (cache or {}).get(sid) or api.get("/api/session/" + urllib.parse.quote(sid, safe=""))["data"]
        return item if item["id"] == sid else None
    # Compatibility for older terminal reporters: title matching can recover
    # statistics, but the panel never uses it to identify or merge rows.
    title = title_of(target.get("title"))
    if not title:
        return None
    # Some CLI terminal titles are already ellipsized before Herdr receives
    # them. Only an explicit long ellipsis suffix permits prefix matching;
    # ordinary titles still require equality. Never choose the newest match.
    prefix = title[:-1].rstrip() if title.endswith("…") else ""
    truncated = len(prefix) >= 16

    def matches(item):
        actual = item.get("title", "")
        return actual == title or (truncated and actual.startswith(prefix))

    found = []
    cursor = None
    for _ in range(5):
        query = {"search": prefix if truncated else title, "limit": "100"}
        if cursor:
            query["cursor"] = cursor
        page = api.get("/api/session", **query)
        items = page["data"]
        found.extend(item for item in items if matches(item))
        # V2 cursors may include a next cursor even at the final item.
        if len(items) < 100:
            break
        cursor = page.get("cursor", {}).get("next")
        if not cursor:
            break
    else:
        raise Unavailable()
    unique = {item["id"]: item for item in found}
    exact = {sid: item for sid, item in unique.items() if item.get("title") == title}
    if exact:
        unique = exact
    # Launch cwd can differ from the session's location. Use it only to
    # disambiguate equal titles, never pick the first/most recently used session.
    candidates = list(unique.values())
    if len(candidates) > 1:
        cwd = target.get("cwd")
        candidates = [s for s in candidates if s.get("location", {}).get("directory") == cwd]
    match = candidates[0] if len(candidates) == 1 else None
    previous = target.get("presentationID")
    if previous:
        # A second session can reuse the old caption while the terminal still
        # shows it. Withdraw the display rather than switching to another ID.
        if unique:
            return match if match and match["id"] == previous else None
        try:
            item = (cache or {}).get(previous) or api.get("/api/session/" + urllib.parse.quote(previous, safe=""))["data"]
        except urllib.error.HTTPError as error:
            if error.code == 404:
                return None
            raise
        return item if item.get("id") == previous else None
    return match


def same_service(api, candidate):
    def endpoint(url):
        parts = urllib.parse.urlsplit(url)
        if (parts.scheme not in ("http", "https") or not parts.hostname or parts.username is not None
                or parts.query or parts.fragment):
            return None
        port = parts.port if parts.port is not None else (443 if parts.scheme == "https" else 80)
        return parts.scheme, parts.hostname, port, parts.path.rstrip("/")

    try:
        registered = endpoint(api.url)
        return registered is not None and registered == endpoint(candidate)
    except (AttributeError, TypeError, ValueError):
        return False


def hidden_session(session):
    return bool(session.get("parentID")) or (session.get("time") or {}).get("archived") is not None


def active_sessions(api):
    active = api.get("/api/session/active")["data"]
    if not isinstance(active, dict) or len(active) > 128:
        raise Unavailable()
    return active


def recent_sessions(api, now):
    deadline = api.deadline
    api.deadline = min(deadline, time.monotonic() + 1)
    try:
        items = api.get("/api/session", parentID="null", archived="false",
                        order="desc", limit=str(RECENT_SESSION_LIMIT))["data"]
        for item in items[:RECENT_SESSION_LIMIT]:
            stamps = item.get("time") or {}
            # Completion can happen long after creation. Do not use `updated`
            # or `viewed`: viewing/renaming an old session is not new work.
            if any(isinstance(stamp, (int, float)) and 0 <= now - stamp <= RECENT_SESSION_WINDOW_MS
                   for stamp in (stamps.get("created"), stamps.get("idle"))):
                yield item
    except Exception:
        # Recent-history lookup is optional; active discovery stays available.
        return
    finally:
        api.deadline = deadline


def collect_panel(api, targets, include_archived=False):
    """The same active snapshot feeds terminal metrics and discovery."""
    active = active_sessions(api)
    cache = {}

    def lookup(sid):
        try:
            item = api.get("/api/session/" + urllib.parse.quote(sid, safe=""))["data"]
            return item if item["id"] == sid else None
        except Exception:
            return None

    running_ids = {sid for sid, status in active.items()
                   if sid.startswith("ses") and status.get("type") == "running"}
    ids = sorted(running_ids)
    if ids:
        # Discovery has a small budget of its own; optional display metadata
        # cannot monopolize the lease or starve existing terminal metrics.
        deadline = api.deadline
        api.deadline = min(deadline, time.monotonic() + 3)
        try:
            with concurrent.futures.ThreadPoolExecutor(max_workers=6) as pool:
                for sid, item in zip(ids, pool.map(lookup, ids)):
                    if item is None:
                        continue
                    cache[sid] = item
        finally:
            api.deadline = deadline
    now = int(time.time() * 1000)
    for item in recent_sessions(api, now):
        cache.setdefault(item["id"], item)
    archived_history = set()
    if include_archived:
        api.archive_available = False
        deadline = api.deadline
        api.deadline = min(deadline, time.monotonic() + 1)
        try:
            items = api.get("/api/session", parentID="null", archived="true",
                            order="desc", limit=str(RECENT_SESSION_LIMIT))["data"]
            for item in items[:RECENT_SESSION_LIMIT]:
                cache.setdefault(item["id"], item)
                archived_history.add(item["id"])
            api.archive_available = True
        except Exception:
            # A history read must not interrupt active-session discovery.
            pass
        finally:
            api.deadline = deadline
    background = []
    for sid, item in cache.items():
        stamps = item.get("time") or {}
        archived_at = stamps.get("archived")
        if not sid.startswith("ses") or item.get("parentID") or (archived_at is not None and not include_archived):
            continue
        archive_activity = None
        if archived_at is not None:
            archive_activity = max(stamps.get(key) or 0 for key in ("created", "busy", "idle"))
            if not 0 <= now - archive_activity < ARCHIVE_WINDOW_MS:
                continue
        status = "working" if sid in running_ids else "done" if archived_at is None and (item.get("outcome") or stamps.get("idle")) else "idle"
        background.append({
            "sessionID": sid, "title": item.get("title") or "OpenCode",
            "folder": (item.get("location") or {}).get("directory"),
            "status": status, "meta": listed_model(read_model(item.get("model"))),
            **({"archivedAt": archived_at, "archiveAgeMs": now - archive_activity,
                "archiveListed": sid in archived_history} if archived_at is not None else {}),
        })
    snapshot = {}
    if targets:
        try:
            collect(api, targets, active=active, cache=cache, output=snapshot)
        except Exception:
            for target in targets:
                info = snapshot.setdefault(target["address"], {"title": target["title"]})
                if not info.get("excluded") and "meta" not in info:
                    info["error"] = "Session metrics are temporarily unavailable"
    # Reuse attached metadata when available. Detached rows otherwise take one
    # bounded read for the latest assistant, never a scan of the transcript.
    attached = {info["sessionID"]: info["meta"] for info in snapshot.values() if "meta" in info}
    unresolved = []
    for row in background:
        if not row["meta"]["modelID"]:
            known = attached.get(row["sessionID"])
            if known and known.get("modelID"):
                row["meta"] = {key: known.get(key) for key in ("modelID", "providerID", "variant", "modelFromHistory")}
            elif not known and "archivedAt" not in row and row["status"] != "idle" and not cache[row["sessionID"]].get("revert"):
                unresolved.append(row)
    if unresolved:
        deadline = api.deadline
        api.deadline = min(deadline, time.monotonic() + 1)

        try:
            with concurrent.futures.ThreadPoolExecutor(max_workers=6) as pool:
                models = pool.map(lambda row: last_assistant_model(api, row["sessionID"]), unresolved)
                for row, model in zip(unresolved, models):
                    if model:
                        row["meta"] = listed_model(None, model)
        finally:
            api.deadline = deadline
    if include_archived:
        archive_metrics(api, background, cache)
    return snapshot, background


def archive_metrics(api, rows, sessions):
    """Reuse the foreground counters, updating at most six archive rows per snapshot."""
    previous = getattr(api, "archive_metrics_cache", {})
    dirty = getattr(api, "dirty_sessions", set())
    entries = {}
    pending = []
    for row in rows:
        if "archivedAt" not in row:
            continue
        sid = row["sessionID"]
        session = sessions[sid]
        stamps = session.get("time") or {}
        version = hashlib.sha256(json.dumps([
            [stamps.get(key) for key in ("updated", "busy", "idle")],
            session.get("model"), session.get("tokens"), session.get("revert"), row["status"],
        ], sort_keys=True).encode()).hexdigest()
        entry = previous.get(sid, {})
        if sid in dirty:
            entry = {**entry, "dirty": True}
        meta = entry.get("meta")
        if entry:
            entries[sid] = entry
        if meta:
            row["meta"] = {**row["meta"], **{key: value for key, value in meta.items()
                                             if key not in ("metricsCache", "durationState")}}
        if (entry.get("version") != version or entry.get("dirty")
                or not (meta and meta.get("durationReady") and "contextError" not in meta)
                or (meta.get("contextLimitUnavailable") and time.time() - entry["at"] >= ARCHIVE_LIMIT_RETRY_SECONDS)):
            pending.append((entry.get("at", 0), version, row))
    pending.sort(key=lambda item: item[0])

    def update(item):
        _, version, row = item
        sid = row["sessionID"]
        entry = entries.get(sid, {})
        old = entry.get("meta") or {}
        if entry.get("dirty"):
            old = {key: value for key, value in old.items() if key != "metricsCache"}
        meta = session_metrics(api, sessions[sid], old, row["status"] == "working")
        for key in ("totalTokens", "usage"):
            meta.pop(key, None)
        duration = meta.get("durationState")
        if duration and len(duration["pending"]) > 4:
            duration["pending"] = dict(list(duration["pending"].items())[-4:])
        entries[sid] = {"version": version, "meta": meta, "at": time.time()}
        row["meta"] = {**row["meta"], **{key: value for key, value in meta.items()
                                         if key not in ("metricsCache", "durationState")}}

    deadline = api.deadline
    try:
        if pending and deadline - time.monotonic() > 3:
            api.deadline = min(deadline, time.monotonic() + 4)
            with concurrent.futures.ThreadPoolExecutor(max_workers=6) as pool:
                list(pool.map(update, pending[:6]))
    finally:
        api.deadline = deadline
    api.archive_metrics_cache = entries


def collect(api, targets, *, active=None, cache=None, output=None):
    cache = {} if cache is None else cache
    output = {} if output is None else output
    matched = {}
    model_cache = {}
    for target in targets:
        probe = target.get("resumeProbe")
        if target.get("foreignService") or (probe and not same_service(api, probe.get("server"))):
            output[target["address"]] = {"title": target["title"], "resumeVerified": False,
                                         "error": "OpenCode terminal service is not confirmed"}
            continue
        try:
            session = match_session(api, target, cache)
        except Exception:
            output[target["address"]] = {"title": target["title"], "error": "Session lookup is temporarily unavailable"}
            if target.get("sessionID"):
                output[target["address"]]["sessionID"] = target["sessionID"]
            continue
        if session is None:
            output[target["address"]] = {"title": target["title"], "matchMissing": True,
                                         "error": "Session match is missing or ambiguous"}
            continue
        cache[session["id"]] = session
        output[target["address"]] = {"title": target["title"], "sessionID": session["id"],
                                     "sessionTitle": session.get("title")}
        if probe and (not probe.get("id") or session["id"] == probe["id"]):
            output[target["address"]]["resumeVerified"] = True
        if hidden_session(session):
            output[target["address"]]["excluded"] = True
            continue
        output[target["address"]]["sessionFolder"] = (session.get("location") or {}).get("directory")
        matched[target["address"]] = session["id"]
    if not matched:
        return output

    active = active_sessions(api) if active is None else active

    def shells_at(directory):
        return api.get("/api/shell", **{"location[directory]": directory})["data"]

    shell_cache = getattr(api, "shell_cache", None)
    if shell_cache and 0 <= time.time() - shell_cache.get("at", 0) < 18:
        shells = {s["id"]: s for s in shell_cache["items"]}
    else:
        locations = api.get("/api/debug/location")
        directories = set(item["directory"] for item in locations)
        if len(directories) > 64:
            raise Unavailable()
        shells = {}
        with concurrent.futures.ThreadPoolExecutor(max_workers=6) as pool:
            for items in pool.map(shells_at, sorted(directories)):
                for shell in items:
                    if shell.get("status") == "running" and shell.get("metadata", {}).get("sessionID"):
                        # Only an allowlisted snapshot may survive exec. Never
                        # cache command arguments/env or arbitrary shell metadata.
                        shells[shell["id"]] = {"id": shell["id"], "program": program_of(shell.get("command")),
                            "pid": shell.get("pid"), "metadata": {"sessionID": shell["metadata"]["sessionID"]}}
        api.shell_cache = {"at": time.time(), "items": list(shells.values())}

    def ancestors(session_id):
        chain = set()
        while session_id:
            if session_id in chain or len(chain) >= 32:
                raise Unavailable()
            chain.add(session_id)
            if session_id not in cache:
                cache[session_id] = api.get("/api/session/" + urllib.parse.quote(session_id, safe=""))["data"]
            session_id = cache[session_id].get("parentID")
        return chain

    # Internal OpenCode subagents are sessions, not Herdr child terminals.
    running = {sid: ancestors(sid) for sid, state in active.items() if state.get("type") == "running"}
    owners = {shell["id"]: ancestors(shell["metadata"]["sessionID"]) for shell in shells.values()}
    for target in targets:
        root = matched.get(target["address"])
        if root is None:
            continue
        owned_shells = [shell for shell in shells.values() if root in owners[shell["id"]]]
        own = sum(shell["metadata"]["sessionID"] == root for shell in owned_shells)
        children = sorted(sid for sid, chain in running.items() if sid != root and root in chain)
        output[target["address"]].update({
            "subagents": len(children),
            "subagentsDirect": sum(cache[sid].get("parentID") == root for sid in children),
            "subagentsNested": sum(cache[sid].get("parentID") != root for sid in children),
            "subagentDetails": [
                {"title": cache[sid].get("title", "Untitled session"),
                 "modelID": (cache[sid].get("model") or {}).get("id"),
                 "variant": (cache[sid].get("model") or {}).get("variant"),
                 "totalTokens": token_total(cache[sid].get("tokens")),
                 "nested": cache[sid].get("parentID") != root}
                for sid in children[:8]
            ],
            "shells": len(owned_shells),
            "shellsOwn": own,
            "shellsInherited": len(owned_shells) - own,
            "shellDetails": [
                {
                    "program": shell["program"],
                    "ownerTitle": cache[shell["metadata"]["sessionID"]].get("title", "Untitled session"),
                    "inherited": shell["metadata"]["sessionID"] != root,
                    "ownerActive": shell["metadata"]["sessionID"] in running,
                    "pid": shell.get("pid"),
                }
                for shell in owned_shells[:8]
            ],
            "meta": session_metrics(api, cache[root], target, root in running, model_cache),
        })
    return output


def main():
    if sys.argv[1] == "--check-archive":
        _, _, identity, sid, folder = sys.argv
        try:
            api = API()
            if api.identity == identity:
                session = api.get("/api/session/" + urllib.parse.quote(sid, safe=""))["data"]
                if (session["id"] == sid and not session.get("parentID")
                        and (session.get("time") or {}).get("archived") is not None
                        and (session.get("location") or {}).get("directory") == folder):
                    print("true")
                    return
        except Exception:
            pass
        print("false")
        return
    targets = json.loads(sys.argv[1])
    try:
        result = collect(API(), targets)
    except Exception as error:
        # Errors must never leak the registration, credentials or command output.
        reason = f"HTTP {error.code}" if isinstance(error, urllib.error.HTTPError) else type(error).__name__
        result = {t["address"]: {"title": t["title"], "error": f"OpenCode task API is unavailable ({reason})"} for t in targets}
    print(json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    main()
