import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const source = name => readFileSync(new URL(`../mods/trin-projects/${name}`, import.meta.url), "utf8");
const url = text => `data:text/javascript,${encodeURIComponent(text)}`;
const dataURL = url(source("data.js"));
const { adopt } = await import(dataURL);
const p = (id, folder = "/repo", machine = "host", extra = {}) => ({ id, name: id, folder, machine, space: id, color: "ansi6", ...extra });
const state = (projects, selected = projects[0]?.id) => ({ projects, selected, ignored: [] });
const identity = (machine, folder) => machine === "offline" ? null : JSON.stringify([machine, folder === "/alias" ? "/repo" : folder]);
const reconcile = (s, spaces) => adopt(s, spaces, identity);

test("cleanup combines verified aliases and closed records without losing the live binding or selection", () => {
  const live = p("live"), otherMachine = p("separate", "/alias", "other");
  const offline = [p("offline1", "/repo", "offline"), p("offline2", "/alias", "offline")];
  const result = reconcile(state([p("stale", "/alias"), live, otherMachine, ...offline]), [live]);
  assert.deepEqual(result, state([live, otherMachine, ...offline], "live"));
  assert.equal(reconcile(result, [live]), result);
});

test("reopening an existing root reuses its stable project ID and explicit metadata", () => {
  const old = p("old", "/alias", "host", { name: "Personal name", color: "ansi5" });
  const initial = state([old]);
  assert.equal(adopt(initial, [p("new")], identity, () => true), initial);
  const result = reconcile(state([old]), [p("new")]);
  assert.deepEqual(result, state([{ ...old, space: "new" }]));
});

test("additional Spaces cannot register a project for the same root or its alias", () => {
  const existing = p("existing");
  const initial = state([existing]);
  const extras = [p("same"), p("alias", "/alias"), p("unrelated", "/tmp/job")];
  assert.equal(reconcile(initial, [existing, ...extras]), initial);
  assert.deepEqual(reconcile(initial, extras), state([{ ...existing, space: "same" }]));
  assert.deepEqual(adopt(initial, extras), state([{ ...existing, space: "same" }]));
});

test("reconnecting another project does not claim an ambiguous pending launch", () => {
  const pending = { before: [], name: "launch", folder: "/repo" };
  const launching = p("launch", "/other", "host", { pending });
  const existing = p("existing");
  const initial = state([launching, existing]);
  const a = p("new-a", "/alias", "host", { name: "launch" });
  const b = p("new-b", "/repo", "host", { name: "launch" });
  assert.equal(adopt(initial, [a, b], (_m, folder) => folder, () => true), initial);
  assert.equal(reconcile(initial, [a, b]), initial);
  assert.deepEqual(reconcile(initial, [a]), state([{ ...launching, space: a.id, pending: null }, existing]));
});

test("one Space cannot acknowledge two matching launches, even through different folder names", () => {
  const a = p("a", "/edited", "host", { pending: { before: [], name: "launch", folder: "/repo" } });
  const b = p("b", "/alias", "host", { pending: { before: [], name: "launch", folder: "/alias" } });
  const s = p("created", "/repo", "host", { name: "launch" });
  const initial = state([a, b]);
  assert.equal(reconcile(initial, [s]), initial);
  const acknowledged = { ...a, pending: { ...a.pending, createdSpace: s.id } };
  assert.deepEqual(reconcile(state([acknowledged, b]), [s]), state([{ ...a, space: s.id, pending: null }, b]));
});

test("keep all live spaces and unresolved launch records; remove only stale extras", () => {
  const a = p("a"), b = p("b"), pending = p("pending", "/alias", "host", { pending: { before: ["a", "b"], name: "pending", folder: "/alias" } });
  assert.deepEqual(reconcile(state([p("stale"), a, b, pending]), [a, b]), state([a, b, pending]));
});

test("same display name does not merge distinct folders and missing folders are never grouped", () => {
  const s = state([p("a"), p("b", "/other", "host", { name: "a" }), p("c", null), p("d", null)]);
  assert.equal(reconcile(s, []), s);
});

test("identity resolution is machine scoped and discards a reply after disconnect", async () => {
  const mock = url('export { exec } from ' + JSON.stringify(url('export const exec = (...args) => globalThis.__dedupExec(...args)')));
  const { FolderIdentity } = await import(url(source("folder-identity.js")
    .replace('"herdr"', JSON.stringify(mock)).replace('"./data.js"', JSON.stringify(dataURL))));
  const reader = new FolderIdentity(), tasks = [];
  const cx = { spawn: fn => tasks.push(fn(cx)), notify() {} };
  let reply;
  globalThis.__dedupExec = (_cmd, args, opts) => {
    assert.deepEqual(JSON.parse(args.at(-1)), ["/alias", "/edited", "/repo"]);
    assert.equal(opts.on, "host");
    return new Promise(resolve => { reply = resolve; });
  };
  try {
    const projects = [p("a", "/edited", "host", { pending: { folder: "/repo" } }), p("b", "/alias")];
    const machines = [{ name: "host", layout: "ready" }];
    reader.refresh(projects, [], machines, cx);
    assert.notEqual(reader.key("host", "/alias"), reader.key("host", "/repo"));
    reader.refresh(projects, [], [], cx);
    reply({ code: 0, stdout: '["1:2","1:3","1:2"]' });
    await tasks.shift();
    assert.equal(reader.key("host", "/repo"), null);
    reader.refresh(projects, [], machines, cx);
    reply({ code: 0, stdout: '["1:2","1:3","1:2"]' });
    await tasks.shift();
    assert.equal(reader.key("host", "/alias"), reader.key("host", "/repo"));
  } finally { delete globalThis.__dedupExec; reader.close(); }
});
