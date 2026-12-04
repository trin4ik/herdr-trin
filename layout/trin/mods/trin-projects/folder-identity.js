// Read directory identity on its owning machine, without reading file contents.
import { exec } from "herdr";
import { validFolder } from "./data.js";

const PROGRAM = `import json, os, stat, sys
def identity(path):
    try:
        result = os.stat(path)
        if stat.S_ISDIR(result.st_mode) and result.st_ino:
            return f'{result.st_dev}:{result.st_ino}'
    except (OSError, ValueError):
        pass
    return None
print(json.dumps([identity(path) for path in json.loads(sys.argv[1])]))`;

export class FolderIdentity {
  constructor() { this.machines = new Map(); this.busy = new Set(); }

  refresh(projects, spaces, machines, cx) {
    const ready = new Set(machines.filter(m => m.layout === "ready").map(m => m.name ?? null));
    const paths = new Map([...ready].map(m => [m, new Set()]));
    for (const { machine, folder, pending } of [...projects, ...spaces]) {
      if (validFolder(folder)) paths.get(machine ?? null)?.add(folder);
      if (validFolder(pending?.folder)) paths.get(machine ?? null)?.add(pending.folder);
    }
    for (const machine of this.machines.keys()) if (!ready.has(machine)) this.machines.delete(machine);
    for (const [machine, folders] of paths) {
      const list = [...folders].sort(), signature = JSON.stringify(list);
      if (this.machines.get(machine)?.signature === signature) continue;
      const entry = { signature, list, identities: new Map(), done: !list.length };
      this.machines.set(machine, entry);
    }
    for (const [machine, entry] of this.machines) {
      if (entry.started || this.busy.has(machine)) continue;
      const { list } = entry;
      entry.started = true;
      if (!list.length) continue;
      this.busy.add(machine);
      cx.spawn(async cx => {
        try {
          for (let i = 0; i < list.length && this.machines.get(machine) === entry; i += 32) {
            const batch = list.slice(i, i + 32);
            const reply = await exec("python3", ["-B", "-c", PROGRAM, JSON.stringify(batch)], { on: machine, timeout: 5000 });
            if (reply.code !== 0 || this.machines.get(machine) !== entry) break;
            const ids = JSON.parse(reply.stdout);
            if (!Array.isArray(ids) || ids.length !== batch.length) break;
            ids.forEach((id, j) => { if (typeof id === "string" && /^\d+:\d+$/.test(id)) entry.identities.set(batch[j], id); });
          }
        } catch { /* No filesystem proof: compare only exact paths. */ }
        finally {
          entry.done = true;
          this.busy.delete(machine);
          if (!this.closed) cx.notify();
        }
      });
    }
  }

  resolving(machine) { return this.machines.get(machine)?.done === false; }

  key(machine, folder) {
    const entry = this.machines.get(machine);
    if (!entry) return null; // Do not collapse records on an offline/loading machine.
    const identity = entry.identities.get(folder);
    return JSON.stringify([machine, identity ? "directory" : "path", identity ?? folder]);
  }

  close() { this.closed = true; this.machines.clear(); }
}
