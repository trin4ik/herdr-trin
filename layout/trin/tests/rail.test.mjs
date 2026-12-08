import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import test from "node:test";
import { openingArgv, providerFor, providers } from "../mods/trin-agents/providers/index.js";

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
const session = (name, extra = {}) => ({ id: `ses_${name}`, provider: "opencode", title: name, folder: "/project/src", ...extra });
const key = name => `opencode-session:/ses_${name}`;
const rowID = name => `ag-${key(name)}`;
const mouse = (y, local = 4) => ({ position: { x: 12, y }, local_position: { x: 12, y: local }, bounds: { width: 200, height: 52 } });

function fixture(width = 268, settings = {}) {
  const actions = [], tasks = [];
  const cx = { notify() {}, stop_propagation() {}, spawn: task => tasks.push(task(cx)),
    focus_handle: () => ({ focus() {} }), timer: { after: (_delay, callback) => {
    const task = { callback, cancel() { this.canceled = true; } };
    return task;
  } } };
  const spaces = [{ id: "space", name: "Herdr", active: true, machine: null, tabs: [{ id: "tab" }] }];
  const terminals = [], panes = [], commands = [], badges = [], writes = [], storage = {};
  const t = { accent: "#8ab4f8", chrome: "#101112", selected: "#25272b", muted: "#999999", dim: "#777777",
    idle: "#777777", working: "#d9bc65", blocked: "#e09080", done: "#8cb383", ansi3: "#e3814f" };
  const shared = { "trin.projects.v1": { projects: [{ id: "project", space: "space", name: "Project", folder: "/project" }] } };
  const context = { ...builder, openingArgv, providerFor, providers, Date: { now: () => now },
    props: () => settings, checking: () => true,
    ScrollHandle: { new: () => ({ scroll_to_item() {} }) }, closeOverlay() {},
    bridgeRequest: async (machine, provider, request) => {
      actions.push([machine, provider.id, request]);
      return request.action === "close" ? { closed: now } : {};
    },
    theme: () => t, layout: () => ({ id: "sidebar", size: { px: width } }), window: () => ({ visible: true }),
    spaces: () => spaces, panes: () => panes, terminals: () => terminals, focused: () => null,
    machines: () => [{ name: null, layout: "ready" }], setAgentOrder() {},
    shared: key => shared[key], setShared: (key, value) => { shared[key] = value; writes.push(key); },
    setBadge: value => badges.push(value),
    localStorage: { getItem: key => storage[key] ?? null, setItem: (key, value) => { storage[key] = value; } },
    run: (name, args) => commands.push({ name, args }), openOverlay: spec => commands.push({ name: "overlay", args: spec }),
  };
  vm.runInNewContext(["order", "metrics", "tooltips", "appearance", "binding", "sessions", "main"]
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
  return { cx, panel, setSessions, attach, terminals, panes, commands, badges, writes, storage, context, t, spaces, click, shared, actions, tasks };
}

test("Work and Background pills count rows; only Work gets metrics and attention; render never writes shared", () => {
  const f = fixture();
  f.attach("done"); f.attach("done", "t2");
  f.setSessions([
    session("done", { outcome: "succeeded", unread: true }),
    session("away", { running: true, closed: now, metrics: { meta: { modelID: "m" } } }),
    session("seen", { outcome: "succeeded", closed: now }),
    session("child", { parentID: "ses_done", running: true }),
    session("stand", { archived: true }),
  ]);
  assert.deepEqual(f.badges, ["1"]);
  f.panel.live = true;
  let root = f.panel.render(f.cx);
  assert.equal(text(byID(root, "sessions-work")), "Рабочие 1");
  const background = byID(root, "sessions-background");
  assert.equal(text(background), "Фоновые 1");
  assert.ok(nodes(background).some(n => n.attrs.asset?.[0] === "mods/workspace-chrome/spinner.svg"));
  const writes = [...f.writes];
  f.panel.refreshTask.callback(f.cx);
  assert.deepEqual(f.writes, writes);
  assert.equal(byID(root, rowID("done")).attrs.bg[0], "#3b82f630");
  background.handlers.on_click({}, f.cx);
  root = f.panel.render();
  assert.deepEqual(byID(root, "ag-list").childNodes.map(n => n.attrs.id[0]), [rowID("away")]);
  assert.equal(byID(root, `agent-${key("away")}-model`), undefined);
  assert.deepEqual(f.badges, ["1"], "switching lists does not alter the Dock badge");
});

test("closing closes every tab of the session, moves a working one to Background at once and asks the server", async () => {
  const f = fixture();
  f.attach("busy"); f.attach("busy", "t2");
  f.setSessions([session("busy", { running: true })]);
  byID(f.panel.render(), rowID("busy")).handlers["on_mouse_down:right"](mouse(10), f.cx);
  const menu = f.commands.at(-1).args.props.sessionMenu;
  assert.equal(JSON.stringify(menu), JSON.stringify({ machine: null, provider: "opencode", sessionID: "ses_busy" }));
  f.commands.length = 0;
  f.panel.dismiss(menu, f.cx);
  await Promise.all(f.tasks);
  assert.deepEqual(f.commands.map(({ name, args }) => [name, args?.id]), [["tab.close", "tab"]]);
  f.terminals.length = 0; f.panes.length = 0;
  f.panel.refresh(f.cx);
  assert.deepEqual(f.actions.map(([machine, provider, request]) => [machine, provider, request.action, request.sessionID]),
    [[null, "opencode", "close", "ses_busy"]]);
  assert.equal(f.panel.counts.work, 0);
  assert.equal(f.panel.counts.background, 1);
  // A stale server snapshot does not bring it back.
  f.setSessions([session("busy", { running: true })]);
  assert.equal(f.panel.counts.background, 1);
  f.setSessions([session("busy", { outcome: "succeeded", closed: now })]);
  assert.equal(JSON.stringify(f.panel.counts), JSON.stringify({ work: 0, background: 0 }));
});

test("opening a Background session asks the server to put it back in Work", async () => {
  const f = fixture();
  f.setSessions([session("away", { running: true, closed: now })]);
  f.panel.chooseList("background", f.cx);
  f.click(byID(f.panel.render(), rowID("away")));
  assert.equal(f.commands.at(-1).name, "tab.new");
  await Promise.all(f.tasks);
  assert.equal(JSON.stringify(f.actions), JSON.stringify([[null, "opencode", { action: "open", sessionID: "ses_away" }]]));
});

test("a session without a recorded folder opens in the current space, without a folder", () => {
  const f = fixture();
  f.setSessions([session("nofolder", { running: true, folder: null })]);
  f.click(byID(f.panel.render(), rowID("nofolder")));
  const opened = f.commands.at(-1);
  assert.equal(opened.name, "tab.new");
  assert.equal("folder" in opened.args, false);
  assert.deepEqual(opened.args.argv, ["opencode", "--session", "ses_nofolder"]);
});

test("click on an open session selects its existing tab and pane", () => {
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
  f.setSessions([session("detached", { outcome: "succeeded", unread: true })]);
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
  assert.equal(nodes(content).find(n => n.childNodes.includes("@medium")).attrs.text_color[0], f.t.ansi3);
  assert.match(row.attrs.tooltip[0], /openai\/gpt-fixture · medium.*\nМодель последнего шага/);
});

const agyConversation = "12345678-1234-1234-1234-123456789abc";
const agyAddress = `antigravity-session:/${agyConversation}`;
const agySession = extra => session("agy fixture", { provider: "antigravity", id: agyConversation, ...extra });

test("Antigravity shows its logo, short model and Work metrics; a visible result is marked once per revision", async () => {
  const f = fixture();
  f.terminals.push({ address: "t1", state: "live", foreground: { name: "agy" },
    labels: { "agy.conversation": agyConversation, "agy.model": "4 Neon High",
      "agy.context": "12345", "agy.context_size": "100000" } });
  f.panes.push({ terminal: "t1", pane: "pane-t1", tab: "tab" });
  const tab = f.spaces[0].tabs[0];
  const first = agySession({ unread: true, updated: 10, outcome: "succeeded",
    metrics: { meta: { durationMode: "turn", durationReady: true, durationMs: 5000 } } });
  f.setSessions([session("opencode", { running: true }), first]);
  const root = f.panel.render();
  const detail = byID(root, `agent-${agyAddress}-model`);
  assert.equal(text(detail), "Neon@high");
  assert.equal(nodes(detail).find(n => n.childNodes.includes("@high")).attrs.text_color[0], f.t.ansi3);
  const logo = nodes(detail).find(n => n.attrs.asset);
  assert.equal(logo.attrs.asset[0], "mods/trin-agents/providers/antigravity/logo.svg");
  assert.equal(logo.attrs.text_color[0], f.t.muted);
  const context = byID(root, `agent-${agyAddress}-context`);
  assert.equal(text(context), "12.3k");
  assert.match(context.attrs.tooltip[0], /100,000 tokens/);
  assert.equal(text(byID(root, `agent-${agyAddress}-time`)), "00:05");
  assert.deepEqual(f.actions, []);
  tab.active = true;
  f.context.window = () => ({ visible: false });
  f.panel.refresh(f.cx);
  assert.deepEqual(f.actions, []);
  f.context.window = () => ({ visible: true });
  f.panel.refresh(f.cx);
  f.panel.refresh(f.cx, true);
  await Promise.all(f.tasks);
  assert.deepEqual(f.actions.map(([, provider, request]) => [provider, request.action]), [["antigravity", "view"]]);
  f.setSessions([{ ...first, updated: 11 }]);
  await Promise.all(f.tasks);
  assert.equal(f.actions.length, 2);
  f.terminals.length = 0;
  f.setSessions([{ ...first, closed: now }]);
  f.panel.chooseList("background", f.cx);
  const background = f.panel.render();
  assert.ok(byID(background, `agent-${agyAddress}-model`));
  assert.equal(byID(background, `agent-${agyAddress}-context`), undefined);
  assert.equal(byID(background, `agent-${agyAddress}-time`), undefined);
});

test("Antigravity opens with configured argv and closes all bound tabs from the tab strip", async () => {
  const f = fixture(268, { providerArgv: { antigravity: ["agy", "--conversation", "{id}"] } });
  f.setSessions([agySession({ running: true })]);
  f.click(byID(f.panel.render(), `ag-${agyAddress}`));
  assert.deepEqual(f.commands.at(-1).args.argv, ["agy", "--conversation", agyConversation]);
  f.spaces[0].tabs.push({ id: "duplicate" });
  for (const [address, tab] of [["t1", "tab"], ["t2", "duplicate"]]) {
    f.terminals.push({ address, state: "live", foreground: { name: "agy" }, labels: { "agy.conversation": agyConversation } });
    f.panes.push({ terminal: address, pane: `pane-${address}`, tab });
  }
  f.panel.closeTab("tab", f.cx);
  await Promise.all(f.tasks);
  assert.deepEqual(f.commands.filter(c => c.name === "tab.close").map(c => c.args.id), ["tab", "duplicate"]);
  assert.deepEqual(f.actions.map(([, provider, request]) => [provider, request.action, request.sessionID]),
    [["antigravity", "close", agyConversation]]);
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
