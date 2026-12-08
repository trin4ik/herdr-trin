import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { BUILTINS, categoryStats } from "../mods/trin-agents/categories.js";
import { buildSessions } from "../mods/trin-agents/sessions.js";
import { categoryDocument, categoryMachine, changeCategory } from "../mods/trin-projects/categories.js";

test("the first remote is the default, independent of connection state; this computer can be selected explicitly", () => {
  const local = { name: null, layout: "ready" };
  const hosts = [local, { name: "first", layout: "loading" }, { name: "second", layout: "ready" }];
  assert.equal(categoryMachine(hosts), "first");
  assert.equal(categoryMachine([local]), null);
  assert.equal(categoryMachine(hosts, null), null);
  assert.equal(categoryMachine(hosts, "second"), "second");
  assert.equal(categoryMachine([local], "first"), "first", "do not silently switch documents");
});

test("custom CRUD retains the id; deletion leaves sessions intact and routes them to background", () => {
  const robot = "robot.tasks-1";
  const created = changeCategory(null, robot, { name: "Роботы", emoji: "🤖", notify: false }, true);
  const edited = changeCategory(created, robot, { name: "Важные", emoji: "", notify: true });
  assert.deepEqual(edited, { version: 1, categories: [{ id: robot, name: "Важные", notify: true }] });
  assert.throws(() => changeCategory(edited, "work", null), /Встроенную/);
  assert.throws(() => changeCategory(edited, "background", { name: "Changed", notify: true }), /Встроенную/);
  assert.throws(() => categoryDocument({ version: 2, categories: [] }), /прочитать/);
  assert.throws(() => changeCategory(edited, "wrong\n", { name: "Invalid", notify: false }, true));

  const now = 10000;
  const session = (id, category, properties = {}) => ({
    id, time: { idle: now }, outcome: "succeeded", metrics: { meta: { modelID: "fixture" } },
    metadata: { herdr: { owner: id, category } }, ...properties,
  });
  const snapshots = new Map([[null, [session("ses_bot", robot), session("ses_busy", robot, { running: true }),
    session("ses_unknown", "unknown"), session("ses_seen", robot, { time: { idle: now, viewed: now } })]]]);
  const view = doc => buildSessions(snapshots, { all: [], preferred: new Map() }, [], now, new Map(), [...BUILTINS, ...doc.categories]).rows;
  const quiet = view(created), loud = view(edited);
  assert.equal(categoryStats(quiet).counts.get(robot), 3);
  assert.equal(categoryStats(quiet).running.has(robot), true);
  assert.equal(categoryStats(quiet).badge, null);
  assert.ok(quiet.every(row => row.metrics === null));
  assert.equal(categoryStats(loud).badge, "1");
  assert.equal(categoryStats(loud).counts.get(robot), 3);
  assert.equal(categoryStats(loud).running.has(robot), false);
  assert.equal(loud[0].metrics.meta.modelID, "fixture");
  assert.equal(loud[2].category, "background");
  assert.equal(loud[2].metrics, null);

  const deleted = changeCategory(edited, robot, null);
  const rows = view(deleted);
  assert.equal(categoryStats(rows).counts.get("background"), 4);
  assert.equal(categoryStats(rows).badge, null);
  assert.equal(snapshots.get(null)[0].metadata.herdr.category, robot);
  assert.throws(() => changeCategory(deleted, robot, { name: "Already deleted", notify: false }), /уже удалена/);
});

test("follow reads and watches only the selected document, discarding a late packet after switching", async () => {
  const calls = [], tasks = [], published = [];
  const src = fs.readFileSync(new URL("../mods/trin-projects/category-store.js", import.meta.url), "utf8")
    .replace(/^import [^;]+;\n/gm, "").replace(/^export /gm, "");
  class CoreDocument {
    constructor(machine, name) { Object.assign(this, { machine, name }); }
    async identify() { calls.push(["identify", this.machine, this.name]); return { filtered: true }; }
    async get() { return { value: null, version: 0 }; }
    watch(version, filtered) {
      return new Promise(resolve => calls.push(["watch", this.machine, this.name, version, filtered, resolve]));
    }
  }
  const cx = { spawn: task => tasks.push(task(cx)) };
  const machineReady = (list, host) => list.some(machine => machine.name === host && machine.layout === "ready");
  const sandbox = { CoreDocument, categoryDocument, machineReady };
  vm.runInNewContext(src + "\nthis.CategoryStore = CategoryStore;", sandbox);
  const store = new sandbox.CategoryStore(() => published.push([store.machine, store.categories.map(category => category.id)]));
  const hosts = [{ name: "remote", layout: "ready" }, { name: null, layout: "ready" }];
  const tick = async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); };
  store.sync("remote", hosts, cx);
  store.sync("remote", hosts, cx);
  await tick();
  assert.deepEqual(calls.map(call => call.slice(0, 5)), [
    ["identify", "remote", "trin.categories"],
    ["watch", "remote", "trin.categories", 0, true],
  ]);
  const document = { version: 1, categories: [{ id: "robots", name: "Robots", notify: false }] };
  calls.at(-1)[5]({ version: 1, value: document });
  await tick();
  assert.deepEqual(published.at(-1), ["remote", ["robots"]]);
  const stale = calls.at(-1)[5];
  store.sync(null, hosts, cx);
  stale({ version: 2, value: document });
  await tick();
  assert.equal(published.length, 3);
  assert.equal(published.at(-1)[0], null);
  assert.equal(published.at(-1)[1].length, 0);
  store.close();
  calls.at(-1)[5](null);
  await Promise.all(tasks);
});
