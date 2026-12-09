import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import test from "node:test";
import { providers } from "../mods/trin-agents/providers/index.js";

function setup(registry) {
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
    providers,
    appHome: () => "/fixture", readTextFile: async path => path,
    exec: (cmd, args, opts) => new Promise((resolve, reject) => calls.push({ cmd, args, opts, resolve, reject })),
  };
  vm.runInNewContext(source + "\nthis.Feed = SessionFeed;", sandbox);
  const feed = new sandbox.Feed(() => snapshots.push(feed.snapshots.get("remote")), registry);
  const ready = [{ name: "remote", layout: "ready" }], bindings = { preferred: new Map() };
  const tick = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
  return { calls, timers, tasks, snapshots, cx, feed, ready, bindings, tick };
}

test("one long poll per ready machine, immediate renewal, bounded backoff, and disconnect cleanup", async () => {
  const { calls, timers, tasks, snapshots, cx, feed, ready, bindings, tick } = setup([providers[0]]);
  feed.sync(ready, bindings, cx);
  feed.sync(ready, bindings, cx);
  await tick();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, "python3");
  assert.equal(calls[0].opts.on, "remote");
  assert.equal(calls[0].opts.timeout, 20000);
  assert.deepEqual(Object.keys(JSON.parse(calls[0].args[3])), ["attached", "folders"]);
  calls[0].resolve({ code: 0, stdout: '{"ok":true,"sessions":[{"id":"ses_fixture"}],"state":"cursor"}' });
  await tick();
  assert.equal(calls.length, 2);
  assert.equal(JSON.parse(calls[1].args[3]).state, "cursor");
  assert.deepEqual([...snapshots[0]].map(s => [s.provider, s.id]), [["opencode", "ses_fixture"]]);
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

test("ready machine polls each provider separately; absent provider sleeps and rejoins", async () => {
  const { calls, timers, tasks, cx, feed, ready, tick } = setup();
  const id = "12345678-1234-1234-1234-123456789abc";
  const bindings = { preferred: new Map([["agy", { provider: "antigravity", sessionID: id, machine: "remote" }]]) };
  feed.sync(ready, bindings, cx);
  await tick();
  assert.equal(calls.length, 2);
  const [oc, agy] = calls;
  assert.match(oc.args[2], /providers\/opencode\/bridge.py$/);
  assert.match(agy.args[2], /providers\/antigravity\/bridge.py$/);
  assert.deepEqual(JSON.parse(oc.args[3]).attached, []);
  assert.deepEqual(JSON.parse(agy.args[3]).attached, [id]);
  oc.resolve({ code: 0, stdout: '{"ok":true,"sessions":[{"id":"ses_fixture"}]}' });
  agy.resolve({ code: 0, stdout: '{"ok":true,"available":false}' });
  await tick();
  assert.equal(timers.at(-1).delay, 600000);
  assert.equal(calls.length, 3);
  feed.sync(ready, bindings, cx);
  await tick();
  assert.equal(calls.length, 3);
  timers.at(-1).callback(cx);
  await tick();
  calls.at(-1).resolve({ code: 0, stdout: JSON.stringify({ ok: true, sessions: [{ id }] }) });
  await tick();
  assert.deepEqual([...feed.snapshots.get("remote")].map(s => s.id), ["ses_fixture", id]);
  feed.close();
  for (const call of calls) call.resolve({ code: 0, stdout: "{}" });
  await Promise.all(tasks);
});

test("a request that never settles is dropped at the deadline and when the machine reconnects", async () => {
  const { calls, timers, tasks, snapshots, cx, feed, ready, bindings, tick } = setup([providers[0]]);
  feed.sync(ready, bindings, cx);
  await tick();
  assert.equal(calls.length, 1);
  // exec never answers: the deadline fails the request and the job retries.
  const deadline = timers.find(timer => timer.delay === 25000 && !timer.canceled);
  deadline.callback(cx);
  await tick();
  assert.equal(timers.at(-1).delay, 1000);
  timers.at(-1).callback(cx);
  await tick();
  assert.equal(calls.length, 2);
  // The connection drops mid-request and comes back; the hung request must not
  // keep the job, so a fresh one starts at once.
  feed.sync([], bindings, cx);
  await tick();
  assert.equal(feed.jobs.size, 0);
  feed.sync(ready, bindings, cx);
  await tick();
  assert.equal(calls.length, 3);
  calls[2].resolve({ code: 0, stdout: '{"ok":true,"sessions":[{"id":"ses_back"}]}' });
  await tick();
  assert.deepEqual([...snapshots.at(-1)].map(s => s.id), ["ses_back"]);
  calls[1].resolve({ code: 0, stdout: '{"ok":true,"sessions":[{"id":"ses_late"}]}' });
  await tick();
  assert.deepEqual([...feed.snapshots.get("remote")].map(s => s.id), ["ses_back"]);
  feed.close();
  for (const call of calls) call.resolve({ code: 0, stdout: "{}" });
  await Promise.all(tasks);
});
