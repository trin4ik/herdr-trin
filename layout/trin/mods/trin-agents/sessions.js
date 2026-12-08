// Join normalized snapshots with windows and project registry data.
import { sessionAddress } from "./binding.js";
import { providerFor } from "./providers/index.js";

export const SESSIONS_KEY = "trin.sessions.v2";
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
export function sessionList(session, open) {
  if (session.parentID || session.archived) return null;
  if (open) return "work";
  if (!session.running && !session.unread) return null;
  return session.closed == null ? "work" : "background";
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

export function buildSessions(snapshots, bindings, projects, paths = new Map()) {
  const rows = new Map(), titles = new Map();
  const visible = new Set(bindings.all.filter(b => b.visible).map(b => b.id));
  for (const [machine, sessions] of snapshots) for (const session of sessions) {
    const provider = providerFor(session.provider);
    if (!provider) continue;
    const id = sessionAddress(machine, provider.id, session.id);
    const title = session.title || provider.name;
    titles.set(id, title);
    const terminal = bindings.preferred.get(id);
    const list = sessionList(session, Boolean(terminal));
    if (!list) continue;
    const notify = list === "work";
    const unseen = Boolean(session.unread && !terminal?.focused);
    const { folder } = session;
    // Some tools update their own index late; their open terminal is the live truth.
    const live = provider.terminalStatus ? terminal?.state : null;
    const running = session.running || live === "working" || live === "blocked";
    const blocked = terminal?.blocked || live === "blocked";
    const status = running ? (blocked ? "blocked" : "working")
      : session.outcome === "failed" ? "failed" : session.outcome === "succeeded" && unseen ? "done" : "idle";
    const model = provider.model?.(terminal?.model || session.model);
    let metrics = notify ? session.metrics : null;
    if (metrics?.meta && running && !session.running) metrics = { ...metrics, meta: { ...metrics.meta, durationRunning: true } };
    if (notify && (terminal?.contextTokens != null || terminal?.contextLimit != null)) {
      metrics = { ...metrics, meta: { ...metrics?.meta,
        contextTokens: terminal.contextTokens ?? metrics?.meta?.contextTokens,
        contextLimit: terminal.contextLimit ?? metrics?.meta?.contextLimit } };
    }
    rows.set(id, { id, provider: provider.id, sessionID: session.id, machine, folder, list, notify, terminal, title, status,
      model, viewRevision: provider.view && session.unread ? (session.updated ?? true) : null,
      visible: visible.has(id), closed: session.closed, updated: session.updated,
      attention: notify && (status === "blocked" || (unseen && (status === "done" || status === "failed"))),
      project: projectFor(projects, machine, folder, paths.get(machine)), metrics });
  }
  const byTerminal = Object.fromEntries(bindings.all.filter(b => b.labeled && titles.has(b.id))
    .sort((a, b) => a.address.localeCompare(b.address))
    .map(b => [b.address, { provider: b.provider, machine: b.machine, sessionID: b.sessionID, title: titles.get(b.id), ...b.proof }]));
  const combined = [...rows.values()];
  // Mix providers by recency without changing the default order of a single provider.
  if (new Set(combined.map(row => row.provider)).size > 1) {
    combined.sort((a, b) => (b.updated ?? 0) - (a.updated ?? 0));
  }
  return { rows: combined, projection: { byTerminal } };
}

export function sameProjection(next, previous) {
  const before = previous?.byTerminal;
  const entries = Object.entries(next.byTerminal);
  return Boolean(before && Object.keys(before).length === entries.length
    && entries.every(([address, value]) => {
      const old = before[address];
      return old && value.provider === old.provider && value.machine === old.machine && value.sessionID === old.sessionID
        && value.title === old.title && value.label === old.label && value.program === old.program;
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
