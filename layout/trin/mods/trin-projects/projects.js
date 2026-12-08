import { exec, machines, notify, spaces } from "herdr";
import { documentOf, freshID, migrate, moveProject, nativeID, nextColor, uiID, updateProject } from "./data.js";
import { creationTab, hasCreationTab, nativeSpaces, plan } from "./reconcile.js";
import { CoreDocument } from "./store.js";

const docFor = machine => new CoreDocument(machine, "trin.projects");
const nativeFor = machine => new CoreDocument(machine, "herdr-app");
const rows = packet => packet.value?.spaces ?? [];
const migrationFlag = core => `registry-migrated:${core}`;

export async function herdrCommand(command, args) {
  const result = await exec("herdr-app", ["do", command, JSON.stringify(args)], { timeout: 30000 });
  const reply = JSON.parse(result.stdout || "{}");
  if (reply.error) throw Object.assign(Error(reply.error), { reported: true });
  if (result.code !== 0) throw Error(result.stderr || `Не выполнена команда ${command}.`);
  return reply;
}

async function withProjectLock(machine, operation) {
  const guard = new CoreDocument(machine, "trin.projects.spaces-lock");
  const token = freshID();
  try {
    if (!await guard.request("lock", { token })) return false;
  } catch (error) {
    if (error.kind === "conflict") return false;
    throw error;
  }
  let nativeMutation = false;
  try {
    const result = await operation(() => { nativeMutation = true; });
    nativeMutation = false;
    return result;
  } catch (error) {
    if (error.reported) nativeMutation = false;
    throw error;
  } finally {
    // A timed-out native command can still reach the layout. Keep the
    // lease on uncertain outcomes; the creation marker survives a crash.
    if (!nativeMutation) await guard.request("unlock", { token });
  }
}

export async function saveProject(machine, id, fields, creating, changeFolder) {
  const save = async (native = null) => docFor(machine).update(value => {
    const document = documentOf(value);
    const before = document.projects.find(p => p.id === id);
    if (!creating && !before) throw Error("Проект уже удалён.");
    if (changeFolder && native?.some(s => s.id === before.space)) throw Error("Папка Space уже задана.");
    if (document.projects.some(p => p.id !== id && p.folder === fields.folder
      && (creating || (changeFolder && before.folder !== fields.folder)))) throw Error("Проект с этой директорией на этой машине уже есть.");
    if (!creating) return updateProject(document, id, { name: fields.name, ...(changeFolder ? { folder: fields.folder } : {}) });
    return { ...document, projects: [...document.projects, { id, ...fields, color: nextColor(document.projects), space: null }] };
  });
  if (!changeFolder) return save();
  const saved = await withProjectLock(machine, async () => save(rows(await nativeFor(machine).get())));
  if (!saved) throw Error("Herdr ещё синхронизирует Spaces. Попробуйте снова.");
}

export class ProjectSync {
  constructor(cache, publish, wake) {
    this.legacy = JSON.parse(localStorage.getItem("legacy-projects") ?? "null");
    if (!this.legacy) {
      this.legacy = cache.projects;
      localStorage.setItem("legacy-projects", JSON.stringify(this.legacy));
    }
    this.cached = new Map();
    for (const p of cache.projects) {
      if (!this.cached.has(p.machine)) this.cached.set(p.machine, []);
      this.cached.get(p.machine).push(p);
    }
    this.hosts = new Map();
    this.publish = publish;
    this.wake = wake;
  }

  close() {
    for (const host of this.hosts.values()) {
      host.retry?.cancel();
      host.resume?.();
    }
    this.hosts.clear();
  }

  sync(cx) {
    const known = new Map(machines().map(m => [m.name, m.layout]));
    for (const [machine, host] of this.hosts) {
      if (known.get(machine) === "ready") continue;
      this.hosts.delete(machine);
      host.retry?.cancel();
      host.resume?.();
    }
    for (const [machine, status] of known) {
      if (status !== "ready" || this.hosts.has(machine)) continue;
      const host = { machine, doc: docFor(machine), native: nativeFor(machine), blocked: new Set() };
      this.hosts.set(machine, host);
      cx.spawn(task => this.follow(host, task));
    }
  }

  active(host) { return this.hosts.get(host.machine) === host; }

  async follow(host, cx) {
    let failures = 0;
    while (this.active(host)) {
      try {
        if (!host.info) {
          const info = await host.doc.identify();
          if (!this.active(host)) return;
          const flag = migrationFlag(info.core);
          const packet = localStorage.getItem(flag) === "1" ? await host.doc.get()
            : await host.doc.update(value => migrate(value, this.legacy, host.machine));
          if (!this.active(host)) return;
          localStorage.setItem(flag, "1");
          this.accept(host, packet);
          host.info = info;
          this.wake(cx);
        }
        const packet = await host.doc.watch(host.packet.version, host.info.filtered);
        if (!this.active(host)) return;
        failures = 0;
        host.blocked.clear();
        if (packet) this.accept(host, packet);
        this.wake(cx);
      } catch (error) {
        if (!this.active(host)) return;
        if (!failures) this.report(host, error);
        await new Promise(resolve => {
          host.resume = resolve;
          host.retry = cx.timer.after(Math.min(30000, 1000 * 2 ** Math.min(failures++, 5)), resolve);
        });
      }
    }
  }

  accept(host, packet) {
    if (!this.active(host) || (host.packet && host.packet.version >= packet.version)) return;
    const document = documentOf(packet.value);
    host.packet = packet;
    this.cached.set(host.machine, document.projects.map(p => ({ ...p, machine: host.machine, space: uiID(p.space, host.machine) })));
    this.publish([...this.cached.values()].flat());
  }

  report(host, error) {
    notify({ title: `Projects · ${host.machine ?? "This computer"}`, body: String(error.message ?? error), level: "error" });
  }

  async waitForNative(host, snapshot, matches) {
    const deadline = Date.now() + 7000;
    while (!matches(rows(snapshot))) {
      const left = (deadline - Date.now()) / 1000;
      if (left <= 0) throw Error("Herdr ещё не сохранил изменение Space.");
      snapshot = await host.native.watch(snapshot.version, host.info.filtered, left) ?? snapshot;
    }
  }

  async reconcile() {
    if (this.reconciling) return false;
    this.reconciling = true;
    try {
      for (const host of this.hosts.values()) {
        if (!host.packet) continue;
        const live = spaces().filter(s => s.machine === host.machine).map(s => ({
          ...s, address: s.id, id: nativeID(s.id), folder: s.folder || host.info.home,
          tabs: s.tabs.map(tab => ({ name: tab.name, address: tab.id })),
        }));
        const decision = plan(documentOf(host.packet.value).projects, live, host.info.core, host.blocked);
        if (!decision) continue;
        let action;
        try {
          const changed = await withProjectLock(host.machine, async markNativeMutation => {
            const packet = await host.doc.get();
            this.accept(host, packet);
            const snapshot = await host.native.get();
            if (!this.active(host)) return false;
            const native = nativeSpaces(rows(snapshot), spaces(), host.machine, host.info.home);
            if (!native) return false;
            action = plan(documentOf(packet.value).projects, native, host.info.core, host.blocked);
            if (!action) return false;
            await this.apply(host, snapshot, action, markNativeMutation);
            return true;
          });
          if (changed) return true;
        } catch (error) {
          if (typeof action?.project === "string") host.blocked.add(action.project);
          if (this.active(host)) this.report(host, error);
        }
      }
      return false;
    } finally {
      this.reconciling = false;
    }
  }

  async apply(host, snapshot, action, markNativeMutation) {
    if (action.kind === "rename") {
      await herdrCommand("space.rename", { id: action.id, name: action.name });
      await this.waitForNative(host, snapshot, list => list.find(s => s.id === nativeID(action.id))?.name === action.name);
    } else if (action.kind === "move") {
      await herdrCommand("space.move", { id: action.id, index: action.index });
      await this.waitForNative(host, snapshot, list => list[action.position]?.id === nativeID(action.id));
    } else if (action.kind === "clear-tab") {
      await herdrCommand("tab.rename", { id: action.id, name: "" });
      await this.waitForNative(host, snapshot, list => !list.some(s =>
        s.tabs?.some(t => t.id === nativeID(action.id) && t.name === action.marker)));
    } else if (action.kind === "create") {
      markNativeMutation();
      const reply = await herdrCommand("space.new", {
        name: action.name, folder: action.folder, tab: creationTab(action.project), machine: host.machine ?? "", focus: false,
      });
      const space = nativeID(reply.space);
      if (!space) throw Error("Herdr не вернул ID нового Space.");
      await this.update(host, document => updateProject(document, action.project, { space }));
      await this.waitForNative(host, snapshot, list => list.some(s => s.id === space));
    } else if (action.kind === "bind") {
      await this.update(host, document => updateProject(document, action.project, { space: action.space }));
    } else if (action.kind === "import") {
      await this.update(host, document => document.projects.some(p => p.space === action.project.space)
        ? document : { ...document, projects: [...document.projects, action.project] });
    } else {
      await this.update(host, document => updateProject(document, action.project, { folder: action.folder }));
    }
  }

  async update(host, change) {
    this.accept(host, await host.doc.update(value => change(documentOf(value))));
  }

  async move(p, target, after) {
    const host = this.hosts.get(p.machine);
    if (!host?.packet) throw Error("Дождитесь подключения машины.");
    await this.update(host, document => moveProject(document, p.id, target, after));
  }

  async remove(p) {
    const host = this.hosts.get(p.machine);
    if (!host?.packet) throw Error("Дождитесь подключения машины.");
    const removed = await withProjectLock(host.machine, async markNativeMutation => {
      const packet = await host.doc.get();
      const current = documentOf(packet.value).projects.find(row => row.id === p.id);
      if (!current) return true;
      const snapshot = await host.native.get();
      if (!this.active(host)) return false;
      const native = nativeSpaces(rows(snapshot), spaces(), host.machine, host.info.home);
      if (!native) return false;
      const linked = native.find(s => s.id === current.space) ?? native.find(s => hasCreationTab(s, p.id));
      if (linked) {
        markNativeMutation();
        await herdrCommand("space.close", { id: linked.address, confirmed: true });
        await this.waitForNative(host, snapshot, list => !list.some(s => s.id === linked.id));
      }
      await this.update(host, document => ({ ...document, projects: document.projects.filter(row => row.id !== p.id) }));
      return true;
    });
    if (!removed) throw Error("Herdr ещё синхронизирует Spaces. Попробуйте снова.");
  }
}
