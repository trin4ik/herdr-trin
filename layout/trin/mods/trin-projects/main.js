// Projects preserve the incumbent Spaces sidebar: same native rows, machine
// headers, avatars and rail. Only identity/lifetime changes; cwd is session data.
import { View, div, image, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { spaces, agents, machines, focused, run, nextCommand, theme, props, layout, notify, knownAgents, openOverlay,
  checking, shared, setShared } from "herdr";
import { MARK, freshID, liveSpace, machineReady, projectForSpace, selectedProject } from "./data.js";
import { read, write, command, overlay } from "./cache.js";
import { initSurface, renderSurface, renderStatus } from "./ui.js";
import { disposeRemoteFolderPicker } from "./remote-picker.js";
import { ProjectIcons, projectIcon } from "./project-icons.js";
import { herdrCommand, ProjectSync } from "./projects.js";
import { isCreationTab } from "./reconcile.js";
import { CategoryStore } from "./category-store.js";
import { CATEGORIES_KEY, STORAGE_MACHINE_KEY, categoryMachine } from "./categories.js";
import { initCategoryForm, renderCategoryForm } from "./category-form.js";

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) { const found = find(child, id); if (found) return found; }
  return null;
}
const narrow = () => (find(layout(), "sidebar")?.size?.px ?? Infinity) < 160;
const focusedSpace = () => focused()?.space;

export default class Projects extends View {
  init(_props, cx) {
    this.closed = false;
    const surface = props()?.surface;
    if (surface === "category-form") { initCategoryForm(this, cx); return; }
    if (surface && surface !== "status") { initSurface(this, cx); return; }
    this.pressed = null; this.over = null;
    this.nativeFocus = focusedSpace();
    this.folded = new Set(JSON.parse(localStorage.getItem("machines.folded") ?? "[]"));
    // The always-visible status strip owns actions, not the hideable sidebar.
    // Sidebar and overlays are presentation only, avoiding duplicate consumers.
    if (surface !== "status" || checking()) return;
    this.projects = new ProjectSync(read(), projects => this.publish(projects), cx => this.queueSync(cx));
    this.categories = new CategoryStore(() => this.publishCategories());
    this.queueSync(cx);
    // A single owner processes project actions; overlays/empty blocks never do.
    cx.spawn(async cx => {
      for (;;) {
        const message = await nextCommand();
        if (this.closed) return;
        try { await this.act(message, cx); } catch (e) { if (!this.closed) notify({ title: "Projects", body: String(e.message ?? e), level: "error" }); }
        if (!this.closed) { this.queueSync(cx); cx.notify(); }
      }
    });
  }

  close() {
    this.closed = true;
    if (this.categoryForm) {
      this.name?.release();
      this.emoji?.release();
    }
    this.icons?.close();
    this.updateTask?.cancel();
    this.projects?.close();
    this.categories?.close();
    disposeRemoteFolderPicker(this);
  }

  queueSync(cx) {
    if (!this.projects || this.updateTask || this.closed) return;
    this.updateTask = cx.timer.after(1, cx => {
      this.updateTask = null;
      if (this.closed) return;
      this.projects.sync(cx);
      const hosts = machines();
      this.categories.sync(categoryMachine(hosts, shared(STORAGE_MACHINE_KEY)?.machine), hosts, cx);
      this.publishCategories();
      this.syncWorkspace();
      if (this.reconcileTask) { this.reconcileAgain = true; return; }
      this.reconcileTask = true;
      cx.spawn(async task => {
        try {
          if (await this.projects.reconcile()) this.reconcileAgain = true;
        } finally {
          this.reconcileTask = false;
          if (this.reconcileAgain) {
            this.reconcileAgain = false;
            this.queueSync(task);
          }
        }
      });
    });
  }

  publishCategories() {
    const { machine, status, categories } = this.categories;
    const snapshot = { machine, status, categories };
    if (JSON.stringify(shared(CATEGORIES_KEY)) !== JSON.stringify(snapshot)) setShared(CATEGORIES_KEY, snapshot);
  }

  publish(projects) {
    if (this.closed) return;
    const state = read();
    const active = focusedSpace();
    const newlyLinked = !projectForSpace(state, active) && projects.find(p => p.space && p.space === active);
    const selected = projects.find(p => p.id === this.requested)?.id
      ?? (newlyLinked && (!state.selected || state.projects.find(p => p.id === state.selected)?.space)
        ? newlyLinked.id : null)
      ?? projects.find(p => p.id === state.selected)?.id
      ?? projects.find(p => p.space && p.space === active)?.id ?? projects[0]?.id ?? null;
    write({ version: 1, projects, selected });
    if (selected && selected === this.requested) this.select(selected);
  }

  syncWorkspace() {
    let state = read();
    const sp = spaces(), active = sp.find(s => s.active), linked = projectForSpace(state, active?.id);
    if (linked && this.nativeFocus && this.nativeFocus !== active.id) {
      state = { ...state, selected: linked.id };
      write(state);
    }
    const selected = selectedProject(state), s = liveSpace(selected, sp);
    const unregistered = active && !linked;
    if (!unregistered && s && !s.active) run("space.select", { id: s.id });
    this.nativeFocus = focusedSpace();
    const workspace = find(layout(), "project-workspace");
    const child = s || unregistered ? "main" : "project-empty";
    if (workspace && workspace.active !== child) run("layout.select", { stack: "project-workspace", child });
    const panel = find(layout(), "panel");
    if (child === "project-empty" && panel && !panel.hidden) run("layout.hide", { id: "panel" });
  }

  select(id) {
    const state = read(), p = state.projects.find(p => p.id === id);
    this.requested = p ? null : id;
    if (!p) return;
    write({ ...state, selected: id });
    const s = liveSpace(p, spaces());
    if (s) run("space.select", { id: s.id });
    this.nativeFocus = focusedSpace();
    this.syncWorkspace();
  }

  async newTab(id, extra = { argv: ["opencode", "--auto"] }) {
    if (this.closed) return;
    const state = read(), all = spaces(), active = all.find(s => s.active);
    const unregistered = !id && active && !projectForSpace(state, active.id);
    const p = state.projects.find(p => p.id === (id ?? state.selected));
    const s = unregistered ? active : liveSpace(p, all);
    if (!s) throw Error("Дождитесь появления Space проекта.");
    if (!machineReady(s, machines())) throw Error(`${s.machine ?? "This computer"}: дождитесь подключения машины.`);
    if (!unregistered) this.select(p.id);
    const folder = unregistered ? s.folder : p.folder;
    const result = await herdrCommand("tab.new", { ...extra, space: s.id, ...(folder ? { folder } : {}) });
    if (typeof result.tab !== "string" || !result.tab) throw Error("Herdr не вернул ID новой вкладки.");
    if (!this.closed) await herdrCommand("tab.move", { id: result.tab, index: 2147483647 });
  }

  startLaunch(id, agentKey, cx) {
    if (this.closed) return;
    const state = read(), p = state.projects.find(p => p.id === (id ?? state.selected));
    const active = spaces().find(s => s.active);
    const unregistered = !id && active && !projectForSpace(state, active.id);
    if (!p && !unregistered) { overlay("form"); return; }
    if (this.jobBusy) throw new Error("Предыдущая сессия ещё запускается. Дождитесь результата.");
    const intended = unregistered ? null : p.id;
    if (intended) this.select(intended);
    this.jobBusy = true;
    cx.spawn(async cx => {
      try {
        let extra = agentKey === "shell" ? {} : { argv: ["opencode", "--auto"] };
        if (agentKey && agentKey !== "shell") {
          if (!machineReady(p, machines())) throw new Error("Машина недоступна.");
          const list = await knownAgents({ on: p.machine });
          if (this.closed || read().selected !== intended) return;
          const agent = list.find(a => a.key === agentKey && a.installed);
          if (!agent) throw new Error("Агент больше не установлен на этой машине.");
          extra = { argv: agent.run, name: agent.name };
        }
        if (this.closed || (intended && !read().projects.some(p => p.id === intended))) return;
        await this.newTab(intended, extra);
      } catch (e) { if (!this.closed) notify({ title: "Projects", body: String(e.message ?? e), level: "error" }); }
      finally {
        this.jobBusy = false;
        if (!this.closed) cx.notify();
      }
    });
  }

  async act(message, cx) {
    const separator = message.indexOf("--"), action = separator < 0 ? message : message.slice(0, separator);
    const id = separator < 0 ? null : decodeURIComponent(message.slice(separator + 2));
    const state = read();
    if (action === "select") this.select(id);
    else if (action === "new-tab") this.startLaunch(id, null, cx);
    else if (action === "new-terminal") this.startLaunch(id, "shell", cx);
    else if (action === "new") overlay("form");
    else if (action === "browse") {
      const machine = id ?? selectedProject(state)?.machine;
      if (!machine || !machines().some(m => m.name === machine)) throw new Error("Укажите добавленную удалённую машину.");
      overlay("form", { machine, browse: true });
    }
    else if (action === "picker") overlay("picker");
    else if (action === "edit") { const p = selectedProject(state); if (p) overlay("form", { project: p.id }); }
    else if (action === "agent-next" || action === "agent-prev") {
      run(action === "agent-next" ? "agent.next" : "agent.prev");
      const p = projectForSpace(read(), focused()?.space);
      if (p) this.select(p.id);
    } else if (action === "tab-index" || action === "tab-next" || action === "tab-prev" || action === "close-tab" || action === "close-pane" || action === "split-right" || action === "split-down" || action === "zoom" || action === "rename-tab" || action === "pane-go" || action === "pane-swap") {
      const p = selectedProject(state), all = spaces(), active = all.find(s => s.active);
      const s = active && !projectForSpace(state, active.id) ? active : liveSpace(p, all);
      // An empty project leaves the native focus behind in another Space.
      // Never let ordinary shortcuts close/split that unrelated terminal.
      if (!s?.active || !machineReady(s, machines())) return;
      if (action === "tab-index") run("tab.select", { index: Number(id) });
      else if (action === "tab-next" || action === "tab-prev") run(action === "tab-next" ? "tab.next" : "tab.prev");
      else if (action === "close-tab") run("tab.close", { id: s.tabs.find(t => t.active)?.id });
      else if (action === "rename-tab") run("tab.rename", { id: s.tabs.find(t => t.active)?.id });
      else if (action === "pane-go" || action === "pane-swap") run(action === "pane-go" ? "pane.go" : "pane.swap", { direction: id });
      else if (action === "split-right" || action === "split-down") run("pane.split", { direction: action === "split-right" ? "right" : "down" });
      else run(action === "zoom" ? "pane.zoom" : "pane.close");
      this.nativeFocus = focusedSpace();
    }
    else if (action === "agent") {
      const split = id.lastIndexOf("|"), projectID = id.slice(0, split), agentKey = id.slice(split + 1);
      this.startLaunch(projectID, agentKey, cx);
    } else if (action === "next" || action === "prev" || action === "index") {
      const list = this.ordered(state), at = list.findIndex(p => p.id === state.selected);
      const p = action === "index" ? list[Number(id) - 1] : list[(at + (action === "next" ? 1 : -1) + list.length) % list.length];
      if (p) this.select(p.id);
    } else if (action === "confirm-remove") {
      const p = state.projects.find(p => p.id === id);
      if (!p) return;
      const token = freshID();
      this.confirmation = { id, token };
      openOverlay({ mod: "confirm", kind: "dialog", width: 440, height: 210, props: { title: `Удалить проект «${p.name}»?`,
        detail: "Проект будет удалён, его Space и запущенные в нём сессии закроются. Директория и файлы останутся на машине.",
        command: { name: `trin-projects.remove--${encodeURIComponent(token)}` } } });
    } else if (action === "remove" && id && this.confirmation?.token === id) {
      const p = state.projects.find(p => p.id === this.confirmation.id);
      this.confirmation = null;
      if (p) await this.projects.remove(p);
    } else if (action === "move") {
      const [from, to, after] = JSON.parse(id);
      const p = state.projects.find(p => p.id === from);
      if (p) await this.projects.move(p, to, after);
    }
  }

  ordered(state) {
    const names = [...new Set(state.projects.map(p => p.machine).filter(Boolean))].sort();
    return [null, ...names].flatMap(machine => state.projects.filter(p => p.machine === machine));
  }

  cancelProjectDrag(cx) {
    if (!this.pressed) return;
    this.pressed = null; this.over = null; this.projectDragging = false;
    cx.notify();
  }

  draggableProject(el, p) {
    return el.on_mouse_down("left", (e, cx) => {
      cx.stop_propagation(); this.pressed = p.id; this.over = p.id;
      this.pressPoint = e?.position; this.projectDragging = false; this.dropAfter = false;
    }).on_mouse_move((e, cx) => {
      if (!this.pressed) return;
      const state = read(), source = state.projects.find(k => k.id === this.pressed);
      if (!source) { this.cancelProjectDrag(cx); return; }
      const moved = this.projectDragging || (this.pressPoint && e?.position
        ? Math.hypot(e.position.x - this.pressPoint.x, e.position.y - this.pressPoint.y) >= 4 : p.id !== source.id);
      const over = moved && source.machine === p.machine ? p.id : null;
      const after = e?.local_position && e?.bounds ? e.local_position.y >= e.bounds.height / 2
        : state.projects.indexOf(source) < state.projects.findIndex(k => k.id === p.id);
      if (this.over !== over || this.dropAfter !== after || this.projectDragging !== moved) {
        this.over = over; this.dropAfter = after; this.projectDragging = moved; cx.notify();
      }
    }).on_mouse_up("left", (_e, cx) => {
      cx.stop_propagation();
      const from = this.pressed, over = this.over, moved = this.projectDragging, after = this.dropAfter;
      this.cancelProjectDrag(cx);
      if (!moved && from === p.id) command("select", p.id);
      else if (moved && over === p.id) command("move", JSON.stringify([from, p.id, after]));
    }).on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); this.cancelProjectDrag(cx); overlay("menu", { project: p.id }); });
  }

  projectDropLine(p, t) {
    return div().id(`project-drop-${p.id}`).absolute().left(0).right(0).h(2).bg(t.accent)
      .when(this.dropAfter, el => el.bottom(0)).when(!this.dropAfter, el => el.top(0));
  }

  row(p, t, collapsed) {
    const state = read(), on = state.selected === p.id, fill = p.color?.startsWith("#") ? p.color : MARK[p.color] ?? t.ansi6;
    const s = liveSpace(p, spaces()), available = machineReady(p, machines());
    const list = agents().filter(a => a.space === s?.id), rank = { blocked: 4, done: 3, working: 2, idle: 1 };
    const status = list.reduce((best, a) => (rank[a.status] ?? 0) > (rank[best] ?? 0) ? a.status : best, null);
    const working = list.some(a => a.status === "working");
    const title = `${p.name}\n${p.machine ?? "This computer"}\n${p.folder}\n${!available ? "Машина недоступна / подключается" : `${s?.tabs?.length ?? 0} сессий`}\nПеретащите выше/ниже в пределах машины`;
    const icon = projectIcon(p);
    const avatar = size => h_flex().size(size).flex_none().rounded(5).overflow_hidden().items_center().justify_center()
      .when(Boolean(icon), el => el.child(image(icon).size_full()))
      .when(!icon, el => el.bg(fill).font_bold().text_color("#ffffff").text_size(collapsed ? 12 : 10.5)
        .child([...p.name][0]?.toUpperCase() ?? "?"));
    if (collapsed) return this.draggableProject(h_flex().id(`project-${p.id}`).relative().h(36).flex_none().justify_center().items_center().cursor_pointer().tooltip(title), p)
      .when(this.projectDragging && this.pressed === p.id, el => el.opacity(0.5))
      .when(this.projectDragging && this.over === p.id && this.pressed !== p.id, el => el.child(this.projectDropLine(p, t)))
      .child(h_flex().size(32).flex_none().rounded(7).items_center().justify_center()
        .when(on, el => el.bg(t.selected).border(1).border_color(t.accent)).when(!on, el => el.hover(s => s.bg(t.hover)))
        .child(avatar(22).when(!available, el => el.opacity(0.55))));
    return this.draggableProject(h_flex().id(`project-${p.id}`).relative().h(30).px(8).gap(9).flex_none().items_center().rounded(8).tooltip(title), p)
      .when(on, el => el.bg(t.selected)).when(!on, el => el.hover(s => s.bg(t.hover)))
      .when(this.projectDragging && this.pressed === p.id, el => el.opacity(0.5))
      .when(this.projectDragging && this.over === p.id && this.pressed !== p.id, el => el.child(this.projectDropLine(p, t)))
      .child(avatar(18).when(!available, el => el.opacity(0.55)))
      .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).child(p.name))
      .when(working, el => el.child(svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(t.working).spin(900)))
      .child(div().flex_none().min_w(18).h(18).px(5).rounded(5).bg(status && status !== "idle" ? t[status] + "26" : t.raised)
        .text_size(10.5).text_color(!available ? t.dim : t[status] ?? t.muted).flex().items_center().justify_center()
        .child(!available ? "·" : String(s?.tabs?.length ?? 0)));
  }

  render(cx) {
    if (props()?.surface === "category-form") return renderCategoryForm(this);
    if (props()?.surface === "status") {
      const topology = JSON.stringify([machines(), spaces().map(s => [s.id, s.name, s.named, s.folder, s.active,
        s.tabs.filter(tab => isCreationTab(tab.name)).map(tab => tab.id)]), focusedSpace(), shared(STORAGE_MACHINE_KEY)]);
      if (topology !== this.topology) {
        this.topology = topology;
        this.queueSync(cx);
      }
      return renderStatus();
    }
    if (props()?.surface) return renderSurface(this, cx);
    const t = theme(), collapsed = narrow();
    let state;
    try { state = read(); } catch (e) { return div().p(12).text_color(t.blocked).child(String(e.message ?? e)); }
    const rows = this.ordered(state);
    if (cx && !checking()) {
      this.icons ??= new ProjectIcons();
      this.icons.sync(rows, machines(), cx);
    }
    const remote = [...new Set([...rows.map(p => p.machine), ...machines().map(m => m.name)].filter(Boolean))].sort();
    const groups = collapsed ? rows.map(p => this.row(p, t, true)) : [null, ...remote].flatMap(machine => {
      const mine = rows.filter(p => p.machine === machine), folded = this.folded?.has(machine);
      const available = machines().find(m => (m.name ?? null) === machine)?.layout;
      if (!remote.length) return mine.map(p => this.row(p, t, false));
      return [h_flex().id(`project-machine-${machine ?? "local"}`).h(26).px(8).gap(7).flex_none().items_center().text_size(11).text_color(t.dim).cursor_pointer().hover(s => s.bg(t.hover))
        .on_click((_e, cx) => { folded ? this.folded.delete(machine) : this.folded.add(machine); localStorage.setItem("machines.folded", JSON.stringify([...this.folded])); cx.notify(); })
        .child(svg(`mods/workspace-chrome/${machine ? "server" : "monitor"}.svg`).size(13).flex_none())
        .child(div().flex_1().min_w(0).truncate().child(machine ?? "This computer"))
        .child(div().id(`project-add-${machine ?? "local"}`).px(4).rounded(4).tooltip("Добавить проект на этой машине").hover(s => s.bg(t.hover).text_color(t.foreground))
          .on_click((_e, cx) => { cx.stop_propagation(); overlay("form", { machine }); }).child("+"))
        .child(div().size(6).rounded(3).flex_none().bg(available === "ready" ? t.ansi2 : t.dim))
        .child(svg(`mods/workspace-chrome/chevron-${folded ? "right" : "down"}.svg`).size(11).flex_none()),
      ...(folded ? [] : mine.map(p => this.row(p, t, false)))];
    });
    return v_flex().size_full().min_h(0).bg(t.chrome).text_size(13)
      .child(h_flex().h(31).pl(collapsed ? 0 : 16).pr(collapsed ? 0 : 10).items_center().text_size(11.5).text_color(t.dim)
        .when(collapsed, el => el.justify_center()).when(!collapsed, el => el.justify_between().child("Projects"))
        .child(div().id("project-new").size(26).flex_none().flex().items_center().justify_center().rounded(6).tooltip("Новый проект")
          .hover(s => s.bg(t.hover).text_color(t.foreground)).on_click(() => overlay("form")).child(svg("mods/workspace-chrome/plus.svg").size(14))))
      .child(v_flex().flex_1().min_h(0).px(collapsed ? 0 : 8).pb(14).overflow_y_scrollbar().when(!collapsed, el => el.mode("always"))
        .on_mouse_up("left", (_e, cx) => this.cancelProjectDrag(cx))
        .on_hover((over, cx) => { if (!over) this.cancelProjectDrag(cx); })
        .on_mouse_down_out((_e, cx) => this.cancelProjectDrag(cx)).children(groups));
  }
}
// Modified derivative of Herdr spaces (Apache-2.0): persistent project controller/UI.
// Original modifications: MIT. See repository THIRD_PARTY.md.
