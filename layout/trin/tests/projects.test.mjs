import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import vm from "node:vm";
import * as data from "../mods/trin-projects/data.js";
import { creationTab, hasCreationTab, nativeSpaces, plan } from "../mods/trin-projects/reconcile.js";

const source = name => fs.readFileSync(new URL(`../mods/trin-projects/${name}.js`, import.meta.url), "utf8")
  .replace(/^import [^;]+;\n/gm, "").replace(/^export /gm, "");
const versionedUpdate = vm.runInNewContext(`${source("store")}\nversionedUpdate`);
const copy = data => JSON.parse(JSON.stringify(data));
const project = (id, folder = `/work/${id}`, space = null) => ({ id, name: id, folder, space, color: "ansi2" });
const native = (id, name, index) => ({ id, address: `remote/${id}`, name, folder: `/work/${name}`, named: true, index });
const doc = (...projects) => ({ version: 1, projects });

test("migration seeds only this machine and preserves machine-local Space IDs", () => {
  const legacy = [
    { ...project("local", "/work/local", "another"), machine: null },
    { ...project("one", "/work/source", "remote/s1"), machine: "remote" },
    { ...project("two", "/work/source", "remote/s2"), machine: "remote" },
    { ...project("late"), machine: "remote", pending: { createdSpace: "remote/s3" } },
  ];
  assert.deepEqual(data.migrate(null, legacy, "remote"), doc(
    project("one", "/work/source", "s1"), project("two", "/work/source", "s2"), project("late", "/work/late", "s3"),
  ));
  const existing = doc(project("device-2", "/work/source", "s1"));
  assert.deepEqual(data.migrate(existing, legacy, "remote"), doc(existing.projects[0], project("late", "/work/late", "s3")));
  assert.equal(data.migrate(existing, legacy, "unknown"), existing);
});

test("old caches cannot overwrite an unknown document format", () => {
  assert.throws(() => data.migrate({ version: 2, projects: [] }, [], null), /формат/);
  assert.throws(() => data.documentOf(doc(project("p", "/work", "one"), project("q", "/work", "one"))), /Повреждена/);
});

test("an outside Space is imported by ID, even if another project has the same folder", () => {
  const unknown = native("s2", "other name", 4);
  unknown.folder = "/work/one";
  assert.deepEqual(plan([project("one", "/work/one", "s1")], [native("s1", "one", 3), unknown], "device"), {
    kind: "import", project: { ...project("space:device:s2", "/work/one", "s2"), name: "other name", color: "ansi6" },
  });
});

test("a vanished Space is recreated without changing project ID or folder", () => {
  assert.deepEqual(plan([project("one", "/work/one", "s1")], [], "device"),
    { kind: "create", project: "one", name: "one", folder: "/work/one" });
});

test("reconciliation follows the stored Space ID, then name and machine-scoped order", () => {
  const a = project("one", "/work/one", "s1"), b = project("two", "/work/two", "s2");
  const s1 = native("s1", "one", 6), s2 = native("s2", "two", 5);
  assert.deepEqual(plan([a, b], [s2, { ...s1, name: "changed outside" }], "device"),
    { kind: "rename", project: "one", id: "remote/s1", name: "one" });
  assert.deepEqual(plan([a, b], [s2, s1], "device"), { kind: "move", id: "remote/s1", index: 5, position: 0 });
  assert.equal(plan(data.moveProject(doc(a, b), "two", "one", false).projects, [s2, s1], "device"), null);
  assert.deepEqual(plan([a, b], [s2, { ...s1, folder: "/space-root" }], "device"),
    { kind: "folder", project: "one", folder: "/space-root" });
});

test("a stale app view cannot turn a persisted Space into a missing Space", () => {
  const snapshot = [{ id: "s", name: "Project", folder: "" }];
  const s = { id: "remote/s", machine: "remote", name: "Project", index: 3 };
  assert.equal(nativeSpaces(snapshot, [], "remote", "/work/home"), null);
  assert.equal(nativeSpaces(snapshot, [{ ...s, name: "old" }], "remote", "/work/home"), null);
  assert.deepEqual(nativeSpaces(snapshot, [s], "remote", "/work/home")[0], {
    id: "s", address: "remote/s", index: 3, name: "Project", folder: "/work/home", named: true, tabs: [],
  });
});

test("an interrupted space.new is recovered by its exact marker without creating or importing a duplicate", () => {
  const p = project("one", "/work/one", "old");
  const s = { ...native("s1", "one", 1), tabs: [{ name: "other tab" }, { name: creationTab(p.id), address: "remote/t1" }] };
  assert.deepEqual(plan([p], [s], "device"), { kind: "bind", project: "one", space: "s1" });
  assert.deepEqual(plan([{ ...p, space: "s1" }], [s], "device"),
    { kind: "clear-tab", id: "remote/t1", marker: creationTab("one") });
});

test("version conflicts reread and reapply the edit without losing an unrelated concurrent change", async () => {
  let current = { value: { a: 1, b: 1 }, version: 3 };
  const calls = [];
  const store = {
    async get() { return current; },
    async set(value, version) {
      calls.push(version);
      if (version === 3) {
        current = { value: { a: 1, b: 2 }, version: 4 };
        throw Object.assign(Error("stale"), { kind: "conflict" });
      }
      current = { value, version: version + 1 };
      return current;
    },
  };
  assert.deepEqual(copy(await versionedUpdate(store, value => ({ ...value, a: 2 }))), { value: { a: 2, b: 2 }, version: 5 });
  assert.deepEqual(calls, [3, 4]);
  await versionedUpdate(store, value => value);
  assert.deepEqual(calls, [3, 4]);
});

function devices(initial) {
  const commands = [];
  const documents = new Map([
    ["trin.projects", { value: initial, version: 1 }],
    ["herdr-app", { value: { spaces: [] }, version: 1 }],
  ]);
  const read = name => documents.get(name) ?? { value: null, version: 0 };
  const set = (name, value, version) => {
    if (read(name).version !== version) throw Object.assign(Error("stale"), { kind: "conflict" });
    const packet = { value, version: version + 1 };
    documents.set(name, packet);
    return packet;
  };
  class CoreDocument {
    constructor(machine, name) { this.name = name; }
    async get() { return read(this.name); }
    async set(value, version) { return set(this.name, value, version); }
    update(change) { return versionedUpdate(this, change); }
    async request(operation, { token }) {
      const { value, version } = await this.get();
      if (operation === "lock" && value || operation === "unlock" && value?.token !== token) return false;
      await this.set(operation === "lock" ? { token } : null, version);
      return true;
    }
  }
  function register(machine) {
    const record = { view: [], projects: [], notifications: [] };
    const context = {
      ...data, creationTab, hasCreationTab, nativeSpaces, plan, CoreDocument,
      localStorage: { getItem: () => null, setItem() {} },
      spaces: () => record.view, notify: value => record.notifications.push(value),
      async exec(command, argv) {
        const kind = argv[1], args = JSON.parse(argv[2]);
        commands.push([kind, args]);
        const doc = read("herdr-app"), prior = doc.value.spaces;
        let reply = { ok: true };
        let next;
        if (kind === "space.new") {
          const id = `s${doc.version}`;
          next = [...prior, { id, name: args.name, folder: args.folder, tabs: [{ id: `tab${doc.version}`, name: args.tab }] }];
          reply = { space: data.uiID(id, machine) };
        } else if (kind === "space.close") {
          next = prior.filter(s => s.id !== data.nativeID(args.id));
        } else if (kind === "tab.rename") {
          next = prior.map(s => ({ ...s, tabs: s.tabs.map(t => ({ ...t, name: "" })) }));
        } else assert.fail(`Unexpected command: ${kind}`);
        set("herdr-app", { spaces: next }, doc.version);
        record.refreshView();
        return { code: 0, stdout: JSON.stringify(reply) };
      },
    };
    const ProjectSync = vm.runInNewContext(`${source("projects")}\nProjectSync`, context);
    const sync = new ProjectSync({ projects: [] }, projects => { record.projects = projects; }, () => {});
    const host = { machine, doc: new CoreDocument(machine, "trin.projects"), native: new CoreDocument(machine, "herdr-app"),
      info: { core: "core", home: "/work/home", filtered: true }, blocked: new Set() };
    host.native.watch = async () => read("herdr-app");
    sync.hosts.set(machine, host);
    sync.accept(host, read("trin.projects"));
    record.sync = sync;
    record.host = host;
    record.refreshView = () => {
      record.view = read("herdr-app").value.spaces.map((s, index) => ({
        ...s, machine, index: index + 1, named: true, id: data.uiID(s.id, machine),
        tabs: s.tabs.map(t => ({ ...t, id: data.uiID(t.id, machine) })),
      }));
    };
    return record;
  }
  return { register, commands, read, set };
}

test("two devices issue just one space.new, even while the second app view is stale", async () => {
  const f = devices(doc(project("one")));
  const first = f.register(null), second = f.register("remote");
  await Promise.all([first.sync.reconcile(), second.sync.reconcile()]);
  await second.sync.reconcile();
  assert.deepEqual(f.commands, [["space.new", {
    name: "one", folder: "/work/one", tab: creationTab("one"), machine: "", focus: false,
  }]]);
  assert.equal(f.read("trin.projects").value.projects[0].space, "s1");
  assert.equal(second.projects[0].space, "remote/s1");
  second.refreshView();
  await second.sync.reconcile();
  assert.deepEqual(f.commands.at(-1), ["tab.rename", { id: "remote/tab1", name: "" }]);
  assert.equal(f.read("herdr-app").value.spaces.length, 1);
  assert.deepEqual([...first.notifications, ...second.notifications], []);
});

test("outside Space import and confirmed removal never rewrite the native document directly", async () => {
  const f = devices(doc());
  const screen = f.register(null);
  f.set("herdr-app", { spaces: [{ id: "outside", name: "Outside", folder: "/work/native", tabs: [] }] }, 1);
  screen.refreshView();
  await screen.sync.reconcile();
  const p = screen.projects[0];
  assert.equal(p.space, "outside");
  assert.equal(f.read("herdr-app").version, 2);
  await screen.sync.remove(p);
  assert.deepEqual(f.commands, [["space.close", { id: "outside", confirmed: true }]]);
  assert.deepEqual(copy(f.read("trin.projects").value), doc());
});
