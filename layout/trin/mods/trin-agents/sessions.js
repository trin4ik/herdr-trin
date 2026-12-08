// Join authoritative OpenCode snapshots with windows and project registry data.
import { sessionAddress } from "./binding.js";

export const SESSIONS_KEY = "trin.sessions.v2";
export const DAY = 24 * 60 * 60 * 1000;
export const LISTS = Object.freeze([
  Object.freeze({ id: "work", name: "Рабочие" }),
  Object.freeze({ id: "background", name: "Фоновые" }),
]);

// The whole rule for the left list, in one place:
// - subagents and archived sessions (test stands) are never listed;
// - a session open in a tab is in Work;
// - a session the person closed is in Background while it still works or
//   has a result they have not seen, and is gone after that;
// - any other session is in Work while it works or has an unseen result.
export function closedAt(session) {
  const tag = session.metadata?.herdr;
  return tag?.owner === session.id && Number.isFinite(tag.closed) ? tag.closed : null;
}

export function sessionList(session, open) {
  if (session.parentID || session.time?.archived != null) return null;
  if (open) return "work";
  const time = session.time ?? {};
  const unread = Boolean(session.outcome) && time.idle > (time.viewed ?? 0);
  if (!session.running && !unread) return null;
  return closedAt(session) == null ? "work" : "background";
}

function directory(path) {
  if (typeof path !== "string") return null;
  const windows = /^(?:[A-Za-z]:[\\/]|\\\\)/.test(path);
  return (windows ? path.replace(/\\/g, "/").toLowerCase() : path).replace(/\/+$/, "");
}

// `paths` maps a spelling to its real path on that machine (bridge `paths`).
export function projectFor(projects, machine, folder, paths = {}) {
  const real = value => (typeof value === "string" && paths[value]) || value;
  const path = directory(real(folder));
  let best = null, length = -1;
  if (path == null) return null;
  for (const project of projects) {
    const prefix = directory(real(project.folder));
    if ((project.machine ?? null) !== machine || !project.folder || prefix == null || prefix.length <= length) continue;
    if (path === prefix || path.startsWith(prefix + "/")) {
      best = project;
      length = prefix.length;
    }
  }
  return best;
}

export function buildSessions(snapshots, bindings, projects, now, paths = new Map()) {
  const rows = new Map(), titles = new Map();
  for (const [machine, sessions] of snapshots) for (const session of sessions) {
    const id = sessionAddress(machine, session.id);
    const title = session.title || "OpenCode";
    titles.set(id, title);
    const terminal = bindings.preferred.get(id);
    const list = sessionList(session, Boolean(terminal));
    if (!list) continue;
    const notify = list === "work", time = session.time ?? {};
    const unseen = time.idle > (time.viewed ?? 0) && !terminal?.focused;
    const folder = session.location?.directory;
    const status = session.running ? (terminal?.blocked ? "blocked" : "working")
      : session.outcome === "failed" ? "failed" : session.outcome === "succeeded" && unseen ? "done" : "idle";
    rows.set(id, { id, sessionID: session.id, machine, folder, list, notify, terminal, title, status,
      attention: notify && (status === "blocked" || (unseen && (status === "done" || status === "failed"))),
      project: projectFor(projects, machine, folder, paths.get(machine)), metrics: notify ? session.metrics : null });
  }
  const byTerminal = Object.fromEntries(bindings.all.filter(b => b.labeled && titles.has(b.id))
    .sort((a, b) => a.address.localeCompare(b.address))
    .map(b => [b.address, { machine: b.machine, sessionID: b.sessionID, title: titles.get(b.id) }]));
  return { rows: [...rows.values()], projection: { byTerminal } };
}

export function sameProjection(next, previous) {
  const before = previous?.byTerminal;
  const entries = Object.entries(next.byTerminal);
  return Boolean(before && Object.keys(before).length === entries.length
    && entries.every(([address, value]) => {
      const old = before[address];
      return old && value.machine === old.machine && value.sessionID === old.sessionID && value.title === old.title;
    }));
}

export function openingSpace(row, spaces, lastActive) {
  const candidates = spaces.filter(s => (s.machine ?? null) === row.machine);
  return candidates.find(s => s.id === row.project?.space) ?? candidates.find(s => s.active)
    ?? candidates.find(s => s.id === lastActive) ?? candidates[0];
}

export class PendingOpens {
  constructor() { this.until = new Map(); }

  reconcile(bindings, now) {
    const labeled = new Set(bindings.all.filter(b => b.labeled).map(b => b.id));
    for (const [id, until] of this.until) {
      if (now >= until || labeled.has(id)) this.until.delete(id);
    }
  }

  begin(id, now) {
    if ((this.until.get(id) ?? 0) > now) return false;
    this.until.set(id, now + 15000);
    return true;
  }
}
