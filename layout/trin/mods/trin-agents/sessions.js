// Join authoritative OpenCode snapshots with windows and project registry data.
import { sessionAddress } from "./binding.js";
import { BUILTINS } from "./categories.js";

export const SESSIONS_KEY = "trin.sessions.v2";
export const DAY = 24 * 60 * 60 * 1000;

export function sessionCategory(session) {
  // A subagent lives only inside its root session, whatever its metadata says.
  if (session.time?.archived != null || session.parentID) return null;
  const tag = session.metadata?.herdr;
  if (tag?.owner === session.id && typeof tag.category === "string" && tag.category.trim()) return tag.category;
  return "work";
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

export function buildSessions(snapshots, bindings, projects, now, paths = new Map(), categories = BUILTINS) {
  const rows = new Map(), titles = new Map();
  const byCategory = new Map(categories.map(item => [item.id, item]));
  for (const [machine, sessions] of snapshots) for (const session of sessions) {
    const id = sessionAddress(machine, session.id);
    const title = session.title || "OpenCode";
    titles.set(id, title);
    const terminal = bindings.preferred.get(id), tagged = sessionCategory(session);
    if (!tagged) continue;
    const { id: category, notify } = byCategory.get(tagged) ?? byCategory.get("background");
    const time = session.time ?? {};
    const recent = [time.idle, time.created, time.updated].some(stamp => Number.isFinite(stamp) && stamp >= now - DAY);
    const unseen = time.idle > (time.viewed ?? 0) && !terminal?.focused;
    // The built-in work inbox keeps unread results. The other categories
    // keep recent sessions regardless of their notification setting.
    // Closing (tab or row menu) hides it until the session starts new work.
    const closed = session.metadata?.herdr?.owner === session.id ? session.metadata.herdr.closed : null;
    const dismissed = Number.isFinite(closed) && !(time.busy > closed);
    const shown = terminal || (!dismissed && (session.running
      || (category === "work" ? unseen && Boolean(session.outcome) : recent)));
    if (!shown) continue;
    const folder = session.location?.directory;
    const status = session.running ? (notify && terminal?.blocked ? "blocked" : "working")
      : session.outcome === "failed" ? "failed" : session.outcome === "succeeded" && unseen ? "done" : "idle";
    rows.set(id, { id, sessionID: session.id, machine, folder, category, notify, terminal, title, status,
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
