export function formatTokens(value) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return "—";
  for (const [size, suffix] of [[1e9, "b"], [1e6, "m"], [1e3, "k"]]) {
    if (value >= size * 0.9995) return `${Number((value / size).toFixed(value / size < 100 ? 1 : 0))}${suffix}`;
  }
  return String(Math.round(value));
}

export function formatActiveTime(ms) {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return "—";
  const seconds = Math.floor(ms / 1000), minutes = Math.floor(seconds / 60);
  const tail = `${String(minutes % 60).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;
  return minutes >= 60 ? `${Math.floor(minutes / 60)}:${tail}` : tail;
}

export function modelLabel(id) {
  if (!id) return "—";
  return id.replace(/^claude-/, "").replace(/^gpt-/, "")
    .replace(/(\d)-(\d)(?=-|$)/g, "$1.$2")
    .replace(/-/g, " ").replace(/\b(opus|sonnet|haiku|sol|fast|mini|nano|terra)\b/g, s => s[0].toUpperCase() + s.slice(1));
}

// History seeds the total once; the server's work status advances it between
// updates. A title or terminal change does not affect the machine/session key.
export class WorkingClock {
  constructor() {
    this.sessions = new Map();
  }

  sync(rows, now) {
    const live = new Set();
    for (const row of rows) {
      live.add(row.id);
      const meta = row.metrics?.meta;
      let state = this.sessions.get(row.id);
      if (!state) {
        state = { totalMs: 0, at: now, working: false, seeded: false };
        this.sessions.set(row.id, state);
      }
      if (state.working) state.totalMs += Math.max(0, now - state.at);
      state.at = now;
      state.working = meta?.durationRunning ?? (row.status === "working");
      // Turn-based durations start over at the next prompt. Seed from the
      // server's elapsed time so a clock difference between machines is harmless.
      if (meta?.durationMode === "turn") {
        if (state.turnStartedAt !== meta.durationStartedAt || (!state.seeded && meta.durationReady)
          || !state.working) {
          state.turnStartedAt = meta.durationStartedAt;
          state.totalMs = meta.durationMs ?? 0;
          state.seeded = meta.durationReady;
        }
        continue;
      }
      if (!state.seeded && meta?.durationReady && Number.isFinite(meta.durationMs)) {
        state.totalMs = Math.max(state.totalMs, meta.durationMs);
        state.seeded = true;
      }
    }
    for (const id of this.sessions.keys()) if (!live.has(id)) this.sessions.delete(id);
  }

  value(id) {
    const state = this.sessions.get(id);
    return state && (state.seeded || state.working || state.totalMs > 0) ? state.totalMs : null;
  }

  ticking(id) {
    return this.sessions.get(id)?.working;
  }
}
