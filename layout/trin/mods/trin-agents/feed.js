// One outstanding OpenCode long poll per ready Herdr machine.
import { appHome, exec, readTextFile } from "herdr";

let script;
export async function bridgeRequest(machine, request) {
  script ??= readTextFile(`${appHome()}/mods/trin-agents/bridge.py`);
  let source;
  try {
    source = await script;
    if (!source) throw Error("Missing bridge");
  } catch (error) {
    script = null;
    throw error;
  }
  // Keep individual argv strings well below OS limits, even with UTF-8.
  const chunks = JSON.stringify(request).match(/[\s\S]{1,8000}/gu);
  const result = await exec("python3", ["-B", "-c", source, ...chunks], { on: machine, timeout: 20000 });
  if (result.code !== 0) throw Error("OpenCode bridge unavailable");
  const value = JSON.parse(result.stdout);
  if (!value.ok) throw Error("OpenCode bridge unavailable");
  return value;
}

export class SessionFeed {
  constructor(update) {
    this.update = update;
    this.jobs = new Map();
    this.snapshots = new Map();
    this.attachments = new Map();
    this.folders = new Map();
    this.paths = new Map();
  }

  sync(machines, bindings, cx, projects = [], notifyCategories = ["work"]) {
    this.notifyCategories = notifyCategories;
    this.folders = new Map();
    for (const { machine = null, folder } of projects) {
      if (typeof folder !== "string") continue;
      if (!this.folders.has(machine)) this.folders.set(machine, []);
      this.folders.get(machine).push(folder);
    }
    const ready = new Set(machines.filter(m => m.layout === "ready").map(m => m.name));
    this.ready = ready;
    this.attachments = new Map();
    for (const { machine, sessionID } of bindings.preferred.values()) {
      if (!this.attachments.has(machine)) this.attachments.set(machine, []);
      this.attachments.get(machine).push(sessionID);
    }
    for (const machine of this.snapshots.keys()) {
      if (!ready.has(machine)) {
        this.snapshots.delete(machine);
        this.paths.delete(machine);
      }
    }
    for (const machine of ready) {
      if (this.jobs.has(machine)) continue;
      const job = {};
      this.jobs.set(machine, job);
      cx.spawn(task => this.follow(machine, job, task));
    }
  }

  async follow(machine, job, cx) {
    let failures = 0, state;
    try {
      while (this.ready.has(machine)) {
        try {
          const packet = await bridgeRequest(machine, { state, attached: this.attachments.get(machine) ?? [],
            folders: this.folders.get(machine) ?? [], notifyCategories: this.notifyCategories });
          if (!this.ready.has(machine)) return;
          failures = 0;
          state = packet.state;
          this.snapshots.set(machine, packet.sessions);
          this.paths.set(machine, packet.paths ?? {});
          this.update(cx);
        } catch {
          if (!this.ready.has(machine)) return;
          // Retain the last server snapshot during short failures.
          const delay = Math.min(30000, 1000 * 2 ** Math.min(failures++, 5));
          await new Promise(resolve => {
            job.timer = cx.timer.after(delay, () => { job.timer = null; resolve(); });
            job.resume = resolve;
          });
        }
      }
    } finally {
      this.jobs.delete(machine);
    }
  }

  close() {
    this.ready = new Set();
    for (const job of this.jobs.values()) {
      job.timer?.cancel();
      job.resume?.();
    }
  }
}
