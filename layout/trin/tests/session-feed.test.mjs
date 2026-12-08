import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import test from "node:test";

test("one long poll per ready machine, immediate renewal, bounded backoff, and disconnect cleanup", async () => {
  const source = fs.readFileSync(new URL("../mods/trin-agents/feed.js", import.meta.url), "utf8")
    .replace(/^import .*;\n/gm, "").replace(/^export /gm, "");
  const calls = [], timers = [], tasks = [], snapshots = [];
  const cx = {
    spawn: task => tasks.push(task(cx)),
    timer: { after: (delay, callback) => {
      const timer = { delay, callback, cancel() { this.canceled = true; } };
      timers.push(timer);
      return timer;
    } },
  };
  const sandbox = {
    appHome: () => "/fixture", readTextFile: async () => "bridge source",
    exec: (cmd, args, opts) => new Promise((resolve, reject) => calls.push({ cmd, args, opts, resolve, reject })),
  };
  vm.runInNewContext(source + "\nthis.Feed = SessionFeed;", sandbox);
  const feed = new sandbox.Feed(() => snapshots.push(feed.snapshots.get("remote")));
  const ready = [{ name: "remote", layout: "ready" }], bindings = { preferred: new Map() };
  const tick = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
  feed.sync(ready, bindings, cx);
  feed.sync(ready, bindings, cx);
  await tick();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, "python3");
  assert.equal(calls[0].opts.on, "remote");
  assert.equal(calls[0].opts.timeout, 20000);
  assert.deepEqual(JSON.parse(calls[0].args[3]).notifyCategories, ["work"]);
  feed.sync(ready, bindings, cx, [], ["work", "custom"]);
  calls[0].resolve({ code: 0, stdout: '{"ok":true,"sessions":["fixture"],"state":"cursor"}' });
  await tick();
  assert.equal(calls.length, 2);
  assert.equal(JSON.parse(calls[1].args[3]).state, "cursor");
  assert.deepEqual(JSON.parse(calls[1].args[3]).notifyCategories, ["work", "custom"]);
  assert.deepEqual([...snapshots[0]], ["fixture"]);
  for (const delay of [1000, 2000, 4000, 8000, 16000, 30000, 30000]) {
    calls.at(-1).reject(Error("disconnect"));
    await tick();
    assert.equal(timers.at(-1).delay, delay);
    timers.at(-1).callback(cx);
    await tick();
  }
  feed.sync([], bindings, cx);
  assert.equal(feed.snapshots.has("remote"), false);
  calls.at(-1).resolve({ code: 0, stdout: '{"ok":true,"sessions":["late"]}' });
  await Promise.all(tasks);
  assert.equal(snapshots.length, 1);
  assert.equal(feed.jobs.size, 0);
});
