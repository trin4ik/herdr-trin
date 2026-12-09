// One outstanding long poll per ready (machine, provider) pair.
import { appHome, exec, readTextFile } from "herdr";
import { providers } from "./providers/index.js";

const scripts = new Map();
const jobKey = (machine, provider) => JSON.stringify([machine, provider]);
const MISSING_DELAY = 10 * 60 * 1000;
// exec's own timeout is 20 s, but a request to a machine whose connection drops
// mid-call may never settle. Without this the job would wait on it forever and
// the provider's sessions would vanish until the mod is reloaded.
const REQUEST_DEADLINE = 25000;

export async function bridgeRequest(machine, provider, request) {
  const path = provider.bridge;
  if (!scripts.has(path)) scripts.set(path, readTextFile(`${appHome()}/${path}`));
  let source;
  try {
    source = await scripts.get(path);
    if (!source) throw Error("Missing bridge");
  } catch (error) {
    scripts.delete(path);
    throw error;
  }
  // Keep individual argv strings well below OS limits, even with UTF-8.
  const chunks = JSON.stringify(request).match(/[\s\S]{1,8000}/gu);
  const result = await exec("python3", ["-B", "-c", source, ...chunks], { on: machine, timeout: 20000 });
  if (result.code !== 0) throw Error("Session bridge unavailable");
  const value = JSON.parse(result.stdout);
  if (!value.ok || (request.action && value.available === false)) throw Error("Session bridge unavailable");
  return value;
}

export class SessionFeed {
  constructor(update, registry = providers) {
    this.update = update;
    this.providers = registry;
    this.jobs = new Map();
    this.snapshots = new Map();
    this.paths = new Map();
  }

  sync(machines, bindings, cx, projects = []) {
    this.folders = new Map();
    for (const { machine = null, folder } of projects) {
      if (typeof folder !== "string") continue;
      if (!this.folders.has(machine)) this.folders.set(machine, []);
      this.folders.get(machine).push(folder);
    }
    this.ready = new Set(machines.filter(m => m.layout === "ready").map(m => m.name));
    this.attachments = new Map();
    for (const { machine, provider, sessionID } of bindings.preferred.values()) {
      const key = jobKey(machine, provider);
      if (!this.attachments.has(key)) this.attachments.set(key, []);
      this.attachments.get(key).push(sessionID);
    }
    for (const job of this.jobs.values()) {
      if (this.ready.has(job.machine)) continue;
      job.generation++;
      job.packet = null;
      job.wake?.();
      this.snapshots.delete(job.machine);
      this.paths.delete(job.machine);
    }
    for (const machine of this.ready) for (const provider of this.providers) {
      const key = jobKey(machine, provider.id);
      if (this.jobs.has(key)) continue;
      const job = { machine, provider, generation: 0 };
      this.jobs.set(key, job);
      cx.spawn(task => this.follow(key, job, task));
    }
  }

  publish(machine, cx) {
    const sessions = [], paths = {};
    for (const provider of this.providers) {
      const packet = this.jobs.get(jobKey(machine, provider.id))?.packet;
      if (!packet) continue;
      sessions.push(...packet.sessions);
      Object.assign(paths, packet.paths);
    }
    this.snapshots.set(machine, sessions);
    this.paths.set(machine, paths);
    this.update(cx);
  }

  async follow(key, job, cx) {
    const { machine, provider } = job;
    let failures = 0;
    try {
      while (this.ready.has(machine)) {
        const { generation } = job;
        let delay;
        try {
          const packet = await this.request(job, cx, bridgeRequest(machine, provider, { state: job.packet?.state,
            attached: this.attachments.get(key) ?? [], folders: this.folders.get(machine) ?? [] }));
          if (generation !== job.generation) continue;
          failures = 0;
          if (packet.available === false) {
            if (job.packet) {
              job.packet = null;
              this.publish(machine, cx);
            }
            delay = MISSING_DELAY;
          } else {
            job.packet = { ...packet, sessions: packet.sessions.filter(s => provider.validID(s.id))
              .map(s => ({ ...s, provider: provider.id })) };
            this.publish(machine, cx);
            continue;
          }
        } catch {
          if (generation !== job.generation) continue;
          // Retain this provider's last snapshot during short failures.
          delay = Math.min(30000, 1000 * 2 ** Math.min(failures++, 5));
        }
        await new Promise(resolve => {
          const timer = cx.timer.after(delay, () => { job.wake = null; resolve(); });
          job.wake = () => { timer.cancel(); job.wake = null; resolve(); };
        });
      }
    } finally {
      this.jobs.delete(key);
    }
  }

  // Settles at the deadline or when sync/close moves the job on, whichever is first.
  request(job, cx, pending) {
    return new Promise((resolve, reject) => {
      let wake = null;
      const settle = () => {
        timer.cancel();
        if (job.wake === wake) job.wake = null;
      };
      const timer = cx.timer.after(REQUEST_DEADLINE, () => { settle(); reject(Error("Session bridge timed out")); });
      wake = job.wake = () => { settle(); reject(Error("Session feed moved on")); };
      pending.then(value => { settle(); resolve(value); }, error => { settle(); reject(error); });
    });
  }

  close() {
    this.ready = new Set();
    for (const job of this.jobs.values()) {
      job.generation++;
      job.wake?.();
    }
  }
}
