import assert from "node:assert/strict";
import test from "node:test";
import { bindTerminals, sessionAddress, terminalBinding } from "../mods/trin-agents/binding.js";
import { buildSessions, DAY, openingSpace, PendingOpens, projectFor, sessionCategory } from "../mods/trin-agents/sessions.js";

const now = 3 * DAY;
const terminal = (address, sid, argv = ["opencode"]) => ({
  address, state: "live", foreground: { name: "opencode", argv },
  labels: sid == null ? {} : { "opencode.session": sid },
});
const info = (id, extra = {}) => ({ id, title: id, time: { created: now, updated: now }, ...extra });
const own = (owner, category) => ({ herdr: { owner, category } });

test("a live label wins over argv; fallback only parses one explicit foreground resume flag", () => {
  const t = terminal("t1", "ses_current", ["opencode", "--session", "ses_previous"]);
  assert.deepEqual(terminalBinding(t), { sessionID: "ses_current", labeled: true });
  t.state = "exited";
  assert.equal(terminalBinding(t), null);
  t.state = "live";
  t.foreground = { name: "zsh", argv: ["zsh", "ses_current"] };
  assert.equal(terminalBinding(t), null);
  t.report = { app: "opencode" };
  assert.deepEqual(terminalBinding(t), { sessionID: "ses_current", labeled: true });
  assert.deepEqual(terminalBinding({ ...t, report: null, foreground: { argv: ["/usr/bin/opencode"] } }),
    { sessionID: "ses_current", labeled: true });
  for (const flag of ["-s", "--session"]) {
    assert.deepEqual(terminalBinding(terminal("t1", null, ["opencode", flag, "ses_previous"])),
      { sessionID: "ses_previous", labeled: false });
  }
  for (const argv of [["opencode", "--auto"], ["opencode", "--", "-s", "ses_previous"],
    ["opencode", "-s", "bad"], ["opencode", "-s", "ses_1", "--session", "ses_2"]]) {
    assert.equal(terminalBinding({ ...terminal("t1", null, argv), records: { ses_legacy: {} } }), null);
  }
  assert.equal(terminalBinding(terminal("t1", "bad", ["opencode", "-s", "ses_previous"])), null);
});

test("session identity is machine-scoped; focused, active tab, and first binding win in that order", () => {
  const ts = ["t1", "t2", "t3", "other/t4"].map(address => terminal(address, "ses_same"));
  const ps = ts.map((t, i) => ({ terminal: t.address, pane: `p${i}`, tab: `tab${i}` }));
  const ss = [{ id: "local", tabs: ps.slice(0, 3).map((p, i) => ({ id: p.tab, active: i === 1 })) },
    { id: "other/space", machine: "other", tabs: [{ id: "tab3" }] }];
  const snapshots = new Map([[null, [info("ses_same", { running: true })]], ["other", [info("ses_same")]]]);
  const bindings = bindTerminals(ts, ps, ss, { terminal: "t3" });
  const { rows, projection } = buildSessions(snapshots, bindings, [], now);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].terminal.address, "t3");
  assert.equal(rows[1].terminal.address, "other/t4");
  assert.deepEqual(Object.keys(projection.byTerminal), ["other/t4", "t1", "t2", "t3"]);
  const id = sessionAddress(null, "ses_same");
  assert.equal(bindTerminals(ts, ps, ss).preferred.get(id).address, "t2");
  ss[0].tabs[1].active = false;
  assert.equal(bindTerminals(ts, ps, ss).preferred.get(id).address, "t1");
});

test("a working terminal without a label or resume ID does not create a row", () => {
  const t = terminal("t1", null, ["opencode", "--auto"]);
  t.report = { app: "opencode", state: "working" };
  const bindings = bindTerminals([t], [], []);
  assert.deepEqual(buildSessions(new Map(), bindings, [], now).rows, []);
  const { rows, projection } = buildSessions(new Map([[null, [info("ses_running", { running: true })]]]), bindings, [], now);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, "working");
  assert.equal(rows[0].terminal, undefined);
  assert.deepEqual(projection.byTerminal, {});
});

test("subagents (tagged or not), inheritance, archive, recency, and quiet statuses are independent of the terminal title", () => {
  const old = { updated: now - 2 * DAY, created: now - 2 * DAY };
  const recent = { idle: now - 100, created: now - 2 * DAY, updated: now - 100 };
  const sessions = [
    info("ses_work", { time: recent, outcome: "succeeded" }),
    info("ses_quiet", { metadata: own("ses_quiet", "background"),
      outcome: "failed", time: recent, metrics: { private: true } }),
    info("ses_custom", { metadata: own("ses_custom", "custom-id") }),
    info("ses_inherited", { parentID: "ses_quiet", metadata: own("ses_quiet", "background"), running: true }),
    info("ses_child", { parentID: "ses_work" }),
    info("ses_tagged_child", { parentID: "ses_work", metadata: own("ses_tagged_child", "work"), running: true }),
    info("ses_archive", { time: { ...recent, archived: now } }),
    info("ses_stale", { time: old }),
    info("ses_open", { time: old }),
    info("ses_running", { time: old, running: true }),
  ];
  const bindings = bindTerminals([terminal("t1", "ses_open"), terminal("t2", "ses_archive")], [], []);
  const { rows } = buildSessions(new Map([[null, sessions]]), bindings, [], now);
  assert.deepEqual(rows.map(r => [r.sessionID, r.category, r.status, r.attention]), [
    ["ses_work", "work", "done", true], ["ses_quiet", "background", "failed", false],
    ["ses_custom", "background", "idle", false], ["ses_open", "work", "idle", false],
    ["ses_running", "work", "working", false],
  ]);
  assert.equal(rows[1].metrics, null);
  assert.equal(sessionCategory(info("ses_root", { metadata: own("ses_other", "background") })), "work");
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

test("opening lock is per machine/session; a label or the 15-second deadline releases it", () => {
  const pending = new PendingOpens();
  const id = sessionAddress(null, "ses_a");
  assert.equal(pending.begin(id, now), true);
  assert.equal(pending.begin(id, now + 1), false);
  assert.equal(pending.begin(sessionAddress("other", "ses_a"), now + 1), true);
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

test("a closed session stays hidden until it starts new work, unless a tab shows it", () => {
  const closed = (busy, extra = {}) => info("ses_closed", { outcome: "succeeded", running: true,
    time: { created: now, updated: now, idle: now, busy }, metadata: { herdr: { owner: "ses_closed", category: "work", closed: now } }, ...extra });
  const empty = { all: [], preferred: new Map() };
  assert.deepEqual(buildSessions(new Map([[null, [closed(now - 1)]]]), empty, [], now).rows, []);
  assert.equal(buildSessions(new Map([[null, [closed(now + 1)]]]), empty, [], now).rows.length, 1);
  const bindings = bindTerminals([terminal("t1", "ses_closed")], [], [], null);
  assert.equal(buildSessions(new Map([[null, [closed(now - 1)]]]), bindings, [], now).rows.length, 1);
});
