import assert from "node:assert/strict";
import test from "node:test";
import { bindTerminals, sessionAddress, terminalBinding } from "../mods/trin-agents/binding.js";
import { buildSessions, openingSpace, PendingOpens, projectFor, sessionList } from "../mods/trin-agents/sessions.js";
import { openingArgv, providerFor, providers } from "../mods/trin-agents/providers/index.js";

const now = 100000;
const opencode = "opencode";
const agyID = "12345678-1234-1234-1234-123456789abc";
const terminal = (address, sid, argv = ["opencode"]) => ({
  address, state: "live", foreground: { name: "opencode", argv },
  labels: sid == null ? {} : { "opencode.session": sid },
});
const info = (id, extra = {}) => ({ provider: opencode, id, title: id, ...extra });
const bindingIdentity = t => {
  const b = terminalBinding(t);
  return b && [b.provider, b.sessionID, b.labeled];
};

test("a live label wins over argv; fallback only parses one explicit foreground resume flag", () => {
  const t = terminal("t1", "ses_current", ["opencode", "--session", "ses_previous"]);
  assert.deepEqual(bindingIdentity(t), [opencode, "ses_current", true]);
  t.state = "exited";
  assert.equal(terminalBinding(t), null);
  t.state = "live";
  t.foreground = { name: "zsh", argv: ["zsh", "ses_current"] };
  assert.equal(terminalBinding(t), null);
  t.report = { app: "opencode" };
  assert.deepEqual(bindingIdentity(t), [opencode, "ses_current", true]);
  assert.deepEqual(bindingIdentity({ ...t, report: null, foreground: { argv: ["/usr/bin/opencode"] } }),
    [opencode, "ses_current", true]);
  for (const flag of ["-s", "--session"]) {
    assert.deepEqual(bindingIdentity(terminal("t1", null, ["opencode", flag, "ses_previous"])),
      [opencode, "ses_previous", false]);
  }
  for (const argv of [["opencode", "--auto"], ["opencode", "--", "-s", "ses_previous"],
    ["opencode", "-s", "bad"], ["opencode", "-s", "ses_1", "--session", "ses_2"]]) {
    assert.equal(terminalBinding({ ...terminal("t1", null, argv), records: { ses_legacy: {} } }), null);
  }
  assert.equal(terminalBinding(terminal("t1", "bad", ["opencode", "-s", "ses_previous"])), null);
});

test("Antigravity is registered, binds only a live agy terminal and opens with a positional ID", () => {
  assert.deepEqual(providers.map(p => p.id), [opencode, "antigravity"]);
  const agy = providerFor("antigravity");
  const t = { state: "live", foreground: { name: "agy" },
    labels: { "agy.conversation": agyID, "agy.model": "gemini-fixture", "agy.context": "0", "agy.context_size": "-1" } };
  const binding = terminalBinding(t);
  assert.deepEqual(bindingIdentity(t), ["antigravity", agyID, true]);
  assert.equal(binding.model, "gemini-fixture");
  assert.equal(binding.contextTokens, 0);
  assert.equal(binding.contextLimit, undefined);
  assert.equal(terminalBinding({ ...t, foreground: { name: "bash" } }), null);
  assert.equal(terminalBinding({ ...t, labels: {} }), null);
  assert.notEqual(sessionAddress(null, agy.id, agyID), sessionAddress(null, opencode, agyID));
  assert.deepEqual(openingArgv(agy, agyID), ["bash", "-ic", 'agy --conversation="$1"', "agy", agyID]);
  assert.deepEqual(openingArgv(agy, agyID, { antigravity: ["agy", "--conversation", "{id}"] }),
    ["agy", "--conversation", agyID]);
  assert.equal(openingArgv(agy, "bad"), null);
});

test("Antigravity model labels use short names and a trailing effort", () => {
  const { model } = providerFor("antigravity");
  for (const [label, name, variant] of [
    ["gemini-4-neon-high", "Neon", "high"],
    ["gemini-4-hydrogen-medium", "Hydrogen", "medium"],
    ["4 Neon High", "Neon", "high"],
    ["Gemini 4 Neon (High)", "Neon", "high"],
    ["Gemini 4 Carbon (Medium)", "Carbon", "medium"],
    ["4 Hydrogen Max", "Hydrogen", "max"],
    ["claude-opus-5-5-thinking", "Opus", undefined],
    ["Claude Opus 5.5", "Opus", undefined],
    ["Claude Opus 5.5 XHigh", "Opus", "xhigh"],
    ["gpt-6.1-sol-low", "GPT", "low"],
    ["experimental-model", "experimental-model", undefined],
  ]) {
    assert.deepEqual(model(label), { name, variant, description: label });
  }
  assert.equal(model(""), null);
});

test("session identity is machine-scoped; focused, active tab, and first binding win in that order", () => {
  const ts = ["t1", "t2", "t3", "other/t4"].map(address => terminal(address, "ses_same"));
  const ps = ts.map((t, i) => ({ terminal: t.address, pane: `p${i}`, tab: `tab${i}` }));
  const ss = [{ id: "local", tabs: ps.slice(0, 3).map((p, i) => ({ id: p.tab, active: i === 1 })) },
    { id: "other/space", machine: "other", tabs: [{ id: "tab3" }] }];
  const snapshots = new Map([[null, [info("ses_same", { running: true })]], ["other", [info("ses_same")]]]);
  const bindings = bindTerminals(ts, ps, ss, { terminal: "t3" });
  const { rows, projection } = buildSessions(snapshots, bindings, []);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].terminal.address, "t3");
  assert.equal(rows[1].terminal.address, "other/t4");
  assert.deepEqual(Object.keys(projection.byTerminal), ["other/t4", "t1", "t2", "t3"]);
  const id = sessionAddress(null, opencode, "ses_same");
  assert.equal(bindTerminals(ts, ps, ss).preferred.get(id).address, "t2");
  ss[0].tabs[1].active = false;
  assert.equal(bindTerminals(ts, ps, ss).preferred.get(id).address, "t1");
});

test("a working terminal without a label or resume ID does not create a row", () => {
  const t = terminal("t1", null, ["opencode", "--auto"]);
  t.report = { app: "opencode", state: "working" };
  const bindings = bindTerminals([t], [], []);
  assert.deepEqual(buildSessions(new Map(), bindings, []).rows, []);
  const { rows, projection } = buildSessions(new Map([[null, [info("ses_running", { running: true })]]]), bindings, []);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, "working");
  assert.equal(rows[0].terminal, undefined);
  assert.deepEqual(projection.byTerminal, {});
});

test("one rule: subagents and archived never; open tab → Work; closed → Background while busy or unread", () => {
  const sessions = [
    info("ses_work", { unread: true, outcome: "succeeded" }),
    info("ses_away", { closed: now, running: true }),
    info("ses_unread", { closed: now, unread: true, outcome: "failed", metrics: { private: true } }),
    info("ses_gone", { closed: now, outcome: "succeeded" }),
    info("ses_mixed", { provider: "antigravity", unread: true, outcome: "succeeded" }),
    info("ses_child", { parentID: "ses_work", running: true }),
    info("ses_archive", { archived: true }),
    info("ses_stale"),
    info("ses_open", { closed: now }),
    info("ses_running", { running: true }),
  ];
  const bindings = bindTerminals([terminal("t1", "ses_open"), terminal("t2", "ses_archive"), terminal("t3", "ses_child")], [], []);
  const { rows } = buildSessions(new Map([[null, sessions]]), bindings, []);
  assert.deepEqual(rows.map(r => [r.sessionID, r.list, r.status, r.attention]), [
    ["ses_work", "work", "done", true], ["ses_away", "background", "working", false],
    ["ses_unread", "background", "failed", false], ["ses_mixed", "work", "done", true],
    ["ses_open", "work", "idle", false], ["ses_running", "work", "working", false],
  ]);
  assert.equal(rows[2].metrics, null);
  assert.equal(sessionList(info("ses_x", { unread: true }), false), "work");
  assert.equal(sessionList(info("ses_x", { unread: false }), false), null);
});

test("longest folder prefix matches whole path components, worktrees and the same machine", () => {
  const base = { id: "p", folder: "/repo/app", space: "remote/p", machine: "remote" };
  const nested = { ...base, id: "q", folder: "/repo/app/.worktrees/feature/" };
  const other = { id: "other", folder: "/repo/app/.worktrees/feature/src", machine: null };
  const projects = [base, nested, other];
  assert.equal(projectFor(projects, "remote", "/repo/app/.worktrees/feature/src"), nested);
  assert.equal(projectFor(projects, "remote", "/repo/app/.worktrees/other"), base);
  assert.equal(projectFor(projects, "remote", "/repo/application"), null);
  assert.equal(projectFor(projects, null, "/repo/app/.worktrees/feature/src"), other);
  assert.equal(openingSpace({ machine: "remote", project: base }, [{ id: "current", active: true }, { id: "remote/p", machine: "remote" }]).id, "remote/p");
  assert.equal(openingSpace({ machine: "remote" }, [{ id: "current", active: true }]), undefined);
});

test("mixed providers share one default recency order", () => {
  const sessions = [
    info("ses_new", { running: true, updated: 30 }),
    info("ses_old", { running: true, updated: 10 }),
    info(agyID, { provider: "antigravity", running: true, updated: 20 }),
  ];
  const { rows } = buildSessions(new Map([[null, sessions]]), bindTerminals([], [], []), []);
  assert.deepEqual(rows.map(r => r.sessionID), ["ses_new", agyID, "ses_old"]);
});

test("opening lock is per machine/session; a label or the 15-second deadline releases it", () => {
  const pending = new PendingOpens();
  const id = sessionAddress(null, opencode, "ses_a");
  assert.equal(pending.begin(id, now), true);
  assert.equal(pending.begin(id, now + 1), false);
  assert.equal(pending.begin(sessionAddress("other", opencode, "ses_a"), now + 1), true);
  pending.reconcile(bindTerminals([terminal("t1", null, ["opencode", "-s", "ses_a"])], [], []), now + 2);
  assert.equal(pending.begin(id, now + 2), false);
  pending.reconcile(bindTerminals([terminal("t1", "ses_a")], [], []), now + 3);
  assert.equal(pending.begin(id, now + 3), true);
  assert.equal(pending.begin(id, now + 15003), true);
});

test("project match resolves symlinked spellings reported by the machine", () => {
  const projects = [{ machine: "srv", folder: "/home/user" }, { machine: "srv", folder: "/home/user/projects/app" }];
  const paths = { "/home/user/projects/app": "/data/user/projects/app" };
  assert.equal(projectFor(projects, "srv", "/data/user/projects/app/.worktrees/x", paths)?.folder, "/home/user/projects/app");
  assert.equal(projectFor(projects, "srv", "/data/user/projects/other", paths), null);
});

test("an Antigravity window that Herdr-core sees working shows the session working even if agy's index is late", () => {
  const id = "594d5079-0975-4051-ab55-87d2218a0de8";
  const t = { address: "box/t1", machine: "box", state: "live", foreground: { name: "agy", argv: ["agy"] },
    labels: { "agy.conversation": id }, status: { app: "antigravity", state: "working" } };
  const row = (state, extra = {}) => buildSessions(new Map([["box", [{ provider: "antigravity", id, title: "x", running: false,
    outcome: "succeeded", metrics: { meta: { durationMode: "turn", durationRunning: false } }, ...extra }]]]),
    bindTerminals([{ ...t, status: { ...t.status, state } }], [], []), []).rows[0];
  assert.equal(row("working").status, "working");
  assert.equal(row("working").metrics.meta.durationRunning, true);
  assert.equal(row("blocked").status, "blocked");
  assert.equal(row("idle").status, "idle");
  const viaPane = buildSessions(new Map([["box", [{ provider: "antigravity", id, title: "x", running: false }]]]),
    bindTerminals([{ ...t, status: undefined }], [{ terminal: "box/t1", tab: "tab", pane: "p1", status: "working" }],
      [{ id: "s", machine: "box", active: true, tabs: [{ id: "tab", active: true }] }]), []).rows[0];
  assert.equal(viaPane.status, "working");
});

test("Antigravity windows started without the hook are bound by --conversation in argv", async () => {
  const { default: agy } = await import("../mods/trin-agents/providers/antigravity/index.js");
  const id = "594d5079-0975-4051-ab55-87d2218a0de8";
  assert.equal(agy.resumeID(["agy", `--conversation=${id}`, "--dangerously-skip-permissions"]), id);
  assert.equal(agy.resumeID(["agy", "-r", id]), id);
  assert.equal(agy.resumeID(["agy", "-c"]), null);
});
