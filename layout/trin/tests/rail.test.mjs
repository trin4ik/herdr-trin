import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import test from "node:test";

function element() {
  const state = { childNodes: [], attrs: {}, handlers: {} };
  const el = new Proxy(state, { get(target, key) {
    if (key in target) return target[key];
    return (...args) => {
      if (key === "child") state.childNodes.push(args[0]);
      else if (key === "children") state.childNodes.push(...args[0]);
      else if (key === "when") { if (args[0]) args[1](el); }
      else if (key === "on_mouse_down" || key === "on_mouse_up") state.handlers[`${key}:${args[0]}`] = args[1];
      else if (key.startsWith("on_")) state.handlers[key] = args.at(-1);
      else state.attrs[key] = args;
      return el;
    };
  } });
  return el;
}

const nodes = el => el && typeof el === "object" ? [el, ...el.childNodes.flatMap(nodes)] : [];
const text = el => el && typeof el === "object" ? el.childNodes.map(text).join("") : String(el ?? "");
const byID = (el, id) => nodes(el).find(n => n.attrs.id?.[0] === id);
const read = file => fs.readFileSync(new URL(`../mods/${file}`, import.meta.url), "utf8")
  .replace(/^import [^;]+;\n/gm, "").replace("export default class", "class").replace(/^export /gm, "");
const builder = { View: class {}, div: element, svg: path => element().asset(path), image: path => element().imagePath(path),
  h_flex: element, v_flex: element };
const now = 20000;
const session = (name, extra = {}) => ({ id: `ses_${name}`, title: name, location: { directory: "/project/src" },
  time: { created: now, idle: now }, ...extra });
const key = name => `opencode-session:/ses_${name}`;
const rowID = name => `ag-${key(name)}`;
const mouse = (y, local = 4) => ({ position: { x: 12, y }, local_position: { x: 12, y: local }, bounds: { width: 200, height: 52 } });

function fixture(width = 268) {
  const actions = [], tasks = [];
  const cx = { notify() {}, stop_propagation() {}, spawn: task => tasks.push(task(cx)),
    focus_handle: () => ({ focus() {} }), timer: { after: (_delay, callback) => {
    const task = { callback, cancel() { this.canceled = true; } };
    return task;
  } } };
  const spaces = [{ id: "space", name: "Herdr", active: true, machine: null, tabs: [{ id: "tab", settled: true }] }];
  const terminals = [], panes = [], commands = [], badges = [], writes = [], storage = {};
  const t = { accent: "#8ab4f8", chrome: "#101112", selected: "#25272b", muted: "#999999", dim: "#777777",
    idle: "#777777", working: "#d9bc65", blocked: "#e09080", done: "#8cb383" };
  const shared = { "trin.projects.v1": { projects: [{ id: "project", space: "space", name: "Project", folder: "/project" }] } };
  const context = { ...builder, Date: { now: () => now }, props: () => ({}), checking: () => true,
    ScrollHandle: { new: () => ({ scroll_to_item() {} }) }, closeOverlay() {},
    bridgeRequest: async (machine, request) => actions.push([machine, request]),
    theme: () => t, layout: () => ({ id: "sidebar", size: { px: width } }), window: () => ({ visible: true }),
    spaces: () => spaces, panes: () => panes, terminals: () => terminals, focused: () => null,
    machines: () => [{ name: null, layout: "ready" }], setAgentOrder() {},
    shared: key => shared[key], setShared: (key, value) => { shared[key] = value; writes.push(key); },
    setBadge: value => badges.push(value),
    localStorage: { getItem: key => storage[key] ?? null, setItem: (key, value) => { storage[key] = value; } },
    run: (name, args) => commands.push({ name, args }), openOverlay: spec => commands.push({ name: "overlay", args: spec }),
  };
  vm.runInNewContext(["order", "metrics", "tooltips", "appearance", "binding", "categories", "category-menu", "category-switch", "sessions", "main"]
    .map(name => read(`trin-agents/${name}.js`)).join("\n") + "\nthis.Panel = Agents;", context);
  const panel = new context.Panel();
  panel.init({}, cx);
  panel.feed = { snapshots: new Map(), sync() {} };
  function setSessions(sessions) {
    panel.feed.snapshots.set(null, sessions);
    panel.refresh(cx, true);
  }
  function attach(name, address = "t1") {
    terminals.push({ address, state: "live", labels: { "opencode.session": `ses_${name}` }, foreground: { name: "opencode" } });
    panes.push({ terminal: address, pane: `pane-${address}`, tab: "tab" });
  }
  const click = node => {
    node.handlers["on_mouse_down:left"](mouse(10), cx);
    node.handlers["on_mouse_up:left"](mouse(10), cx);
  };
  return { cx, panel, setSessions, attach, commands, badges, writes, storage, context, t, spaces, click, shared, actions, tasks };
}

test("pills count each category, only work gets metrics and attention, and render never writes shared", () => {
  const f = fixture();
  f.attach("done"); f.attach("done", "t2");
  f.setSessions([session("done", { outcome: "succeeded" }), session("quiet", {
    running: true, metadata: { herdr: { category: "background", owner: "ses_quiet" } },
  })]);
  assert.deepEqual(f.badges, ["1"]);
  f.panel.live = true;
  let root = f.panel.render(f.cx);
  assert.equal(text(byID(root, "sessions-work")), "Рабочие1");
  const quietPill = byID(root, "sessions-background");
  assert.equal(text(quietPill), "Фоновые1");
  assert.ok(nodes(quietPill).some(n => n.attrs.asset?.[0] === "mods/workspace-chrome/spinner.svg"));
  const writes = [...f.writes];
  f.panel.refreshTask.callback(f.cx);
  assert.deepEqual(f.writes, writes);
  assert.equal(byID(root, rowID("done")).attrs.bg[0], "#3b82f630");
  assert.equal(byID(root, "hidden-sessions"), undefined);
  quietPill.handlers.on_click({}, f.cx);
  root = f.panel.render();
  const quiet = byID(root, rowID("quiet"));
  assert.ok(quiet);
  assert.equal(byID(quiet, `agent-${key("quiet")}-model`), undefined);
  quiet.handlers["on_mouse_down:right"]({}, f.cx);
  assert.equal(f.commands.at(-1).args.props.sessionMenu.category, "background");
  assert.deepEqual(f.badges, ["1"], "switching lists does not alter the Dock badge");
});

test("a custom choice adds a pill; menu and drop move to the requested category", async () => {
  const f = fixture();
  const { cx, panel } = f;
  f.shared["trin.categories.v1"] = { status: "ready", machine: null, categories: [
    { id: "robot", name: "Роботы", emoji: "🤖", notify: false },
    { id: "priority", name: "Важные", notify: true },
  ] };
  f.setSessions([session("work", { running: true }), session("bot", { running: true,
    metadata: { herdr: { category: "robot", owner: "ses_bot" } } })]);
  assert.equal(byID(panel.render(), "sessions-robot"), undefined);
  byID(panel.render(), "sessions-category-menu").handlers.on_click({}, cx);
  f.context.props = () => f.commands.at(-1).args.props;
  const categoryMenu = new f.context.Panel();
  categoryMenu.init({}, cx);
  const robotChoice = byID(categoryMenu.render(), "menu-choose-robot");
  assert.equal(text(robotChoice), "🤖 Роботы 1");
  robotChoice.handlers.on_click({}, cx);
  assert.equal(f.commands.at(-1).name, "trin-agents.show-category--robot");
  panel.chooseCategory("robot", cx);
  const custom = byID(panel.render(), "sessions-robot");
  assert.equal(custom.attrs.bg[0], f.t.selected);
  assert.ok(nodes(custom).some(n => n.attrs.spin));
  assert.equal(byID(panel.render(), rowID("work")), undefined);
  byID(panel.render(), rowID("bot")).handlers["on_mouse_down:right"]({}, cx);
  const sessionMenu = new f.context.Panel();
  sessionMenu.init({}, cx);
  byID(sessionMenu.render(), "menu-move").handlers.on_click({}, cx);
  const targets = sessionMenu.render();
  assert.equal(byID(targets, "menu-move-robot"), undefined);
  assert.ok(byID(targets, "menu-move-work"));
  assert.ok(byID(targets, "menu-move-background"));
  byID(targets, "menu-move-priority").handlers.on_click({}, cx);
  await Promise.all(f.tasks);

  panel.chooseCategory("work", cx);
  byID(panel.render(), rowID("work")).handlers["on_mouse_down:left"](mouse(70), cx);
  byID(panel.render(), "sessions-robot").handlers.on_mouse_move(mouse(32), cx);
  const drop = byID(panel.render(), "sessions-robot");
  assert.equal(drop.attrs.bg[0], f.t.selected);
  assert.equal(drop.attrs.border_t, undefined);
  drop.handlers["on_mouse_up:left"](mouse(32), cx);
  await Promise.all(f.tasks);
  assert.equal(panel.drag, null);
  assert.deepEqual(f.actions.map(([machine, request]) => [machine, request.action, request.sessionID, request.category]), [
    [null, "move", "ses_bot", "priority"], [null, "move", "ses_work", "robot"],
  ]);
});

test("the rail cycles all categories with the current label in the tooltip", () => {
  const f = fixture(44), category = { id: "robot", name: "Роботы", notify: false };
  f.shared["trin.categories.v1"] = { categories: [category] };
  f.setSessions([]);
  for (const label of ["Рабочие", "Фоновые", "Роботы", "Рабочие"]) {
    const switcher = byID(f.panel.render(), "sessions-switch-mode");
    assert.ok(switcher.attrs.tooltip[0].startsWith(`${label} 0`));
    switcher.handlers.on_click({}, f.cx);
  }
});

test("turning off notifications keeps the custom row and clears its badge and readiness highlight", () => {
  const f = fixture(), category = { id: "robot", name: "Роботы", notify: true };
  const snapshot = f.shared["trin.categories.v1"] = { categories: [category] };
  f.setSessions([session("done", { outcome: "succeeded", metrics: { meta: { modelID: "fixture" } },
    metadata: { herdr: { category: "robot", owner: "ses_done" } } })]);
  f.panel.chooseCategory("robot", f.cx);
  const renderRow = () => byID(f.panel.render(), rowID("done"));
  assert.equal(renderRow().attrs.bg[0], "#3b82f630");
  assert.ok(byID(renderRow(), `agent-${key("done")}-model`));
  snapshot.categories = [{ ...category, notify: false }];
  f.panel.refresh(f.cx);
  assert.equal(renderRow().attrs.bg, undefined);
  assert.equal(byID(renderRow(), `agent-${key("done")}-model`), undefined);
  assert.deepEqual(f.badges, ["1", null]);
});

test("a settled session stays in its list; click selects its existing tab and pane", () => {
  const f = fixture();
  f.attach("attached");
  f.setSessions([session("attached")]);
  f.click(byID(f.panel.render(), rowID("attached")));
  assert.deepEqual(f.commands.map(({ name, args }) => [name, args?.id ?? args?.pane]),
    [["trin-projects.select--project", undefined], ["tab.select", "tab"], ["pane.focus", "pane-t1"]]);
  assert.equal(f.shared["trin.projects.v1"].selected, undefined);
});

test("an unattached session opens in the owning Space once, and cannot create a Space", () => {
  const f = fixture();
  f.spaces.push({ id: "home", machine: null, tabs: [] });
  f.shared["trin.projects.v1"].projects.push({ id: "nested", space: "home", folder: "/project/src" });
  f.setSessions([session("detached", { outcome: "succeeded" })]);
  f.click(byID(f.panel.render(), rowID("detached")));
  f.click(byID(f.panel.render(), rowID("detached")));
  assert.deepEqual(f.commands.map(({ name, args }) => [name, args?.space, ...(args?.argv ?? [])]),
    [["trin-projects.select--nested", undefined], ["tab.new", "home", "opencode", "--session", "ses_detached"]]);
});

test("manual ordering keeps click-to-focus and survives later attachment", () => {
  for (const width of [44, 268]) {
    const f = fixture(width);
    f.attach("one");
    f.setSessions([session("one"), session("two", { running: true })]);
    const root = f.panel.render(), first = byID(root, rowID("one")), second = byID(root, rowID("two"));
    first.handlers["on_mouse_down:left"](mouse(10), f.cx);
    second.handlers.on_mouse_move(mouse(50, 40), f.cx);
    second.handlers["on_mouse_up:left"](mouse(50, 40), f.cx);
    assert.deepEqual(JSON.parse(f.storage["sessions.order"]), [key("two"), key("one")]);
    assert.deepEqual(f.commands, []);
    f.attach("two", "t2");
    f.panel.refresh(f.cx);
    const list = byID(f.panel.render(), "ag-list");
    assert.equal(list.childNodes[0].attrs.id[0], rowID("two"));
    f.click(list.childNodes[0]);
    assert.equal(f.commands.at(-1).args.pane, "pane-t2");
  }
});

test("the session rail uses the project icon and can expand without resizing quotas", () => {
  const f = fixture(44);
  f.shared["trin.project-icons.ready"] = { '[null,"/project"]': `data/trin-project-icons/${"a".repeat(64)}.png` };
  f.setSessions([session("work", { running: true })]);
  const root = f.panel.render();
  assert.ok(nodes(byID(root, rowID("work"))).some(n => n.attrs.imagePath));
  assert.equal(byID(root, `agent-${key("work")}-model`), undefined);
  byID(root, "collapse").handlers.on_click();
  assert.deepEqual(f.commands.map(({ name, args }) => [name, args.id, args.px]), [["layout.resize", "sidebar", 268]]);
});

test("Sessions reserves the model icon column without rendering a provider mark or initial", () => {
  const f = fixture();
  f.setSessions([session("work", { running: true, metrics: { meta: { modelID: "gpt-fixture", providerID: "openai",
    variant: "medium", modelFromHistory: true } } })]);
  const row = byID(f.panel.render(), `agent-${key("work")}-model`);
  const [spacer, content] = row.childNodes;
  assert.deepEqual([spacer.attrs.w[0], spacer.attrs.h[0], row.attrs.gap[0]], [18, 18, 7]);
  assert.deepEqual(spacer.childNodes, []);
  assert.ok(!nodes(row).some(n => n.attrs.asset));
  assert.equal(text(content), "fixture@medium");
  assert.match(row.attrs.tooltip[0], /openai\/gpt-fixture · medium.*\nМодель последнего шага/);
});

test("Quotas still shows the existing provider marks", () => {
  const context = { ...builder };
  vm.runInNewContext(read("trin-quotas/main.js") + "\nthis.QuotasPanel = Quotas;", context);
  const panel = new context.QuotasPanel();
  for (const provider of ["openai", "anthropic", "ollama", "kimi", "opencode", "google"]) {
    const path = provider === "google" ? "mods/trin-agents/model-google.svg" : `assets/trin-providers/${provider === "opencode" ? "opencode-logo" : provider}.svg`;
    const mark = nodes(panel.mark({ provider, name: provider }, { muted: "muted" })).find(n => n.attrs.asset);
    assert.equal(mark?.attrs.asset[0], path, provider);
    assert.equal(mark.attrs.text_color[0], "muted");
  }
});

test("work hides a closed, seen session; the menu closes a tab or acknowledges a result", () => {
  const f = fixture();
  f.setSessions([session("old", { outcome: "succeeded", time: { created: now, idle: now, viewed: now } })]);
  assert.equal(byID(f.panel.render(), rowID("old")), undefined);
  f.attach("old");
  f.setSessions([session("old", { outcome: "succeeded", time: { created: now, idle: now, viewed: now } })]);
  byID(f.panel.render(), rowID("old")).handlers["on_mouse_down:right"](mouse(10), f.cx);
  assert.equal(f.commands.at(-1).args.props.sessionMenu.tab, "tab");
});
