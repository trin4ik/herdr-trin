// Native Sessions sidebar: render prepared rows and dispatch user actions.
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { terminals, panes, spaces, machines, focused, run, notify, theme, shared, setShared, setAgentOrder,
  setBadge, layout, checking, nextCommand, props, openOverlay, closeOverlay, window } from "herdr";
import { bindTerminals } from "./binding.js";
import { buildSessions, openingSpace, PendingOpens, projectFor, sameProjection, SESSIONS_KEY } from "./sessions.js";
import { bridgeRequest, SessionFeed } from "./feed.js";
import { WorkingClock } from "./metrics.js";
import { modelDescription, spaceAvatar, statusIndicator, sessionDetails } from "./appearance.js";
import { parseOrder, orderedSessions, moveSession } from "./order.js";
import { BUILTINS, CATEGORIES_KEY, categoryMove, categoryStats } from "./categories.js";
import { initCategoryMenu, renderCategoryMenu } from "./category-menu.js";
import { categorySwitch } from "./category-switch.js";

const ORDER_KEY = "sessions.order";
const DRAG_THRESHOLD = 4;
const COMPLETION_BLUE = "#3b82f6";
const STATUS_LABELS = { working: "В работе", idle: "Ожидает", done: "Готово", blocked: "Нужно ваше действие", failed: "Ошибка" };
const projectState = () => shared("trin.projects.v1");
const pendingMoves = new Set();

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

const narrow = () => (find(layout(), "sidebar")?.size?.px ?? Infinity) < 160;
const currentBindings = list => bindTerminals(terminals(), panes(), list, focused());
const sessionError = body => notify({ title: "Сессии", body, level: "error" });

function toggleSidebar() {
  run("layout.resize", { id: "sidebar", px: shared("sidebar.width") ?? 268 });
}

function selectProject(space) {
  const state = projectState();
  const project = state?.projects?.find(p => p.space === space);
  if (project && state.selected !== project.id) run(`trin-projects.select--${encodeURIComponent(project.id)}`);
}

export default class Agents extends View {
  init(_props, cx) {
    this.menu = props()?.sessionMenu;
    this.categoryMenu = props()?.categoryMenu;
    if (this.menu || this.categoryMenu) {
      initCategoryMenu(this, cx);
      return;
    }
    this.category = "work";
    this.order = parseOrder(localStorage.getItem(ORDER_KEY) ?? localStorage.getItem("pins"));
    this.lastActiveSpaces = new Map();
    this.opening = new PendingOpens();
    this.clock = new WorkingClock();
    this.data = [];
    this.rows = [];
    this.categories = BUILTINS;
    this.stats = categoryStats([]);
    this.live = !checking();
    if (!this.live) return;
    this.feed = new SessionFeed(cx => this.refresh(cx, true));
    this.refresh(cx, true);
    cx.spawn(async cx => {
      while (!this.closed) {
        const command = await nextCommand();
        if (this.closed) return;
        if (command === "show-working") this.chooseCategory("work", cx);
        if (command === "show-background") this.chooseCategory("background", cx);
        if (command.startsWith("show-category--")) this.chooseCategory(command.slice("show-category--".length), cx);
        if (command.startsWith("close-session--")) {
          let target;
          try { target = JSON.parse(decodeURIComponent(command.slice("close-session--".length))); } catch { continue; }
          this.dismiss(target, cx);
        }
      }
    });
  }

  close() {
    this.closed = true;
    this.refreshTask?.cancel();
    this.clockTask?.cancel();
    this.feed?.close();
    if (this.live) setBadge(null);
  }

  queueRefresh(cx) {
    // Herdr exposes topology changes as view invalidations. Coalesce them
    // into an update outside render; this is not a periodic timer.
    if (!this.live || this.refreshTask) return;
    this.refreshTask = cx.timer.after(1, cx => {
      this.refreshTask = null;
      if (!this.closed) this.refresh(cx);
    });
  }

  refresh(cx, fromBridge = false) {
    const now = Date.now(), list = spaces(), bindings = currentBindings(list);
    this.opening.reconcile(bindings, now);
    for (const space of list) {
      if (space.active) this.lastActiveSpaces.set(space.machine ?? null, space.id);
    }
    const hosts = machines(), projects = projectState()?.projects ?? [];
    this.categoryStorage = shared(CATEGORIES_KEY);
    const custom = this.categoryStorage?.categories ?? [];
    const categorySignature = JSON.stringify(custom), categoriesChanged = categorySignature !== this.categorySignature;
    const signature = JSON.stringify([hosts, bindings.all, projects, categorySignature]);
    const topologyChanged = signature !== this.topology;
    if (categoriesChanged) {
      this.categorySignature = categorySignature;
      this.categories = [...BUILTINS, ...custom];
      const known = id => this.categories.some(category => category.id === id);
      if (!known(this.category)) { this.category = "background"; this.drag = null; }
      if (!known(this.customCategory)) this.customCategory = null;
    }
    if (topologyChanged) {
      this.topology = signature;
      this.feed.sync(hosts, bindings, cx, projects, this.categories.filter(category => category.notify).map(category => category.id));
    }
    if (topologyChanged || fromBridge) this.applySnapshot(bindings, projects, now, cx, categoriesChanged);
    this.syncClock(now, cx);
  }

  applySnapshot(bindings, projects, now, cx, categoriesChanged) {
    const { rows, projection } = buildSessions(this.feed.snapshots, bindings, projects, now, this.feed.paths, this.categories);
    if (!sameProjection(projection, shared(SESSIONS_KEY))) setShared(SESSIONS_KEY, projection);
    const signature = JSON.stringify(rows);
    if (this.dataSignature !== signature) {
      this.dataSignature = signature;
      this.data = rows;
      this.stats = categoryStats(rows);
      if (this.badge !== this.stats.badge) {
        this.badge = this.stats.badge;
        setBadge(this.badge);
      }
      this.notifying = rows.filter(row => row.notify);
      this.updateRows(cx);
    } else if (categoriesChanged) this.updateRows(cx);
  }

  syncClock(now, cx) {
    this.clock.sync(this.notifying ?? [], now);
    const ticking = window()?.visible !== false && !narrow()
      && this.rows.some(row => row.notify && row.status === "working");
    if (ticking && !this.clockTask) {
      this.clockTask = cx.timer.after(1000, cx => {
        this.clockTask = null;
        this.syncClock(Date.now(), cx);
        cx.notify();
      });
    } else if (!ticking && this.clockTask) {
      this.clockTask.cancel();
      this.clockTask = null;
    }
  }

  updateRows(cx) {
    this.rows = orderedSessions(this.data.filter(row => row.category === this.category), this.order);
    if (this.drag && !this.rows.some(row => row.id === this.drag.id)) this.drag = null;
    const order = this.rows.map(row => row.terminal?.address).filter(Boolean);
    const signature = JSON.stringify(order);
    if (this.agentOrder !== signature) {
      this.agentOrder = signature;
      setAgentOrder(order);
    }
    cx.notify();
  }

  chooseCategory(category, cx) {
    if (category === this.category || !this.categories.some(item => item.id === category)) return;
    this.category = category;
    if (!BUILTINS.some(item => item.id === category)) this.customCategory = category;
    this.drag = null;
    this.updateRows(cx);
    this.syncClock(Date.now(), cx);
  }

  openSession(row) {
    const list = spaces(), bindings = currentBindings(list);
    const now = Date.now();
    this.opening.reconcile(bindings, now);
    const terminal = bindings.preferred.get(row.id);
    if (terminal) {
      if (terminal.space) selectProject(terminal.space);
      if (terminal.pane) {
        run("tab.select", { id: terminal.tab });
        run("pane.focus", { pane: terminal.pane });
        const body = find(layout(), "session-body");
        if (body?.active === "hidden-tabs-empty") run("layout.select", { stack: body.id, child: "work-body" });
      } else {
        run("terminal.peek", { terminal: terminal.address });
      }
      return;
    }

    const { machine, folder, sessionID } = row;
    if (!machines().some(m => m.name === machine && m.layout === "ready")) {
      sessionError("Машина с этой сессией сейчас недоступна.");
      return;
    }
    if (typeof folder !== "string" || !/^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(folder) || /[\x00-\x1f]/.test(folder)) {
      sessionError("Не удалось определить каталог сессии.");
      return;
    }
    const project = projectFor(projectState()?.projects ?? [], machine, folder, this.feed?.paths?.get(machine));
    const space = openingSpace({ ...row, project }, list, this.lastActiveSpaces.get(machine));
    if (!space) {
      sessionError("На машине сессии нет открытого пространства.");
      return;
    }
    if (!this.opening.begin(row.id, now)) return;
    selectProject(space.id);
    run("tab.new", { space: space.id, folder, argv: ["opencode", "--session", sessionID] });
  }

  closeSession(_cx) {
    // The menu is its own view; the Sessions panel owns the feed and does the work.
    const { machine, sessionID, tab } = this.menu;
    closeOverlay(props().overlay);
    run(`trin-agents.close-session--${encodeURIComponent(JSON.stringify({ machine, sessionID, tab }))}`);
  }

  // Closing a session closes its tab (the OpenCode server keeps any work
  // running) and hides the row until the session starts new work.
  dismiss({ machine = null, sessionID, tab }, cx) {
    if (typeof sessionID !== "string" || !this.feed) return;
    if (tab) run("tab.close", { id: tab });
    const session = this.feed.snapshots.get(machine)?.find(item => item.id === sessionID);
    if (session?.metadata?.herdr?.owner === sessionID) {
      session.metadata.herdr.closed = Date.now();
      this.refresh(cx, true);
    }
    cx.spawn(async () => {
      try {
        await bridgeRequest(machine, { action: "close", sessionID });
      } catch {
        sessionError("Не удалось закрыть сессию.");
      }
    });
  }

  moveCategory(row, target, cx, fromMenu = false) {
    if (!row) return;
    const categories = [...BUILTINS, ...(shared(CATEGORIES_KEY)?.categories ?? [])];
    const request = categoryMove(row, target, categories);
    if (!request) {
      if (fromMenu) sessionError("Эта категория больше недоступна.");
      return;
    }
    this.runSessionAction(cx, row.id, () => bridgeRequest(row.machine, request), "Не удалось перенести сессию.", fromMenu);
  }

  runSessionAction(cx, id, action, failure, fromMenu) {
    if (pendingMoves.has(id)) return;
    pendingMoves.add(id);
    if (fromMenu) {
      this.moving = true;
      cx.notify();
    }
    cx.spawn(async cx => {
      try {
        await action();
        if (fromMenu && !this.closed) closeOverlay(props().overlay);
      } catch {
        sessionError(failure);
      } finally {
        pendingMoves.delete(id);
        if (fromMenu && !this.closed) {
          this.moving = false;
          cx.notify();
        }
      }
    });
  }

  cancelDrag(cx) {
    const redraw = this.drag?.active;
    this.drag = null;
    if (redraw) cx.notify();
  }

  dragTarget(event, id, cx, category = null) {
    const drag = this.drag;
    if (!drag) return;
    const { x, y } = event.position;
    const active = drag.active || Math.hypot(x - drag.start.x, y - drag.start.y) >= DRAG_THRESHOLD;
    const over = active && id !== drag.id ? id : null;
    const after = Boolean(over && event.local_position && event.bounds && event.local_position.y >= event.bounds.height / 2);
    const to = active && category !== drag.category ? category : null;
    if (active !== drag.active || over !== drag.over || after !== drag.after || to !== drag.to) {
      Object.assign(drag, { active, over, after, to });
      cx.notify();
    }
  }

  sortable(element, row, t) {
    const { id } = row;
    return element.relative().accessibility_label(row.title)
      .cursor_grab()
      .when(this.drag?.active && this.drag.id === id, el => el.opacity(0.5).cursor_grabbing())
      .when(this.drag?.over === id, el => el.bg(t.raised).child(div().absolute().right(3).text_size(10).text_color(t.accent)
        .when(this.drag.after, arrow => arrow.bottom(0)).when(!this.drag.after, arrow => arrow.top(0))
        .child(this.drag.after ? "↓" : "↑")))
      .on_mouse_down("left", (event, cx) => {
        cx.stop_propagation();
        this.cancelDrag(cx);
        this.drag = { id, category: row.category, start: event.position, active: false, over: null, after: false, to: null };
      })
      .on_mouse_down("right", (_event, cx) => {
        cx.stop_propagation();
        this.cancelDrag(cx);
        openOverlay({ mod: "trin-agents", kind: "popup", width: 250, props: { sessionMenu: {
          id, machine: row.machine, sessionID: row.sessionID, category: row.category, categories: this.categories,
          tab: row.terminal?.tab ?? null,
        } } });
      })
      .on_mouse_move((event, cx) => {
        if (!this.drag) return;
        cx.stop_propagation();
        this.dragTarget(event, id, cx);
      })
      .on_mouse_up("left", (event, cx) => {
        if (!this.drag) return;
        cx.stop_propagation();
        this.dragTarget(event, id, cx);
        const { id: source, active, over, after } = this.drag;
        this.cancelDrag(cx);
        if (!active && source === id) this.openSession(row);
        else if (active && over && event.local_position && event.bounds) {
          const order = moveSession(this.rows, this.order, source, over, after);
          if (order !== this.order) {
            this.order = order;
            localStorage.setItem(ORDER_KEY, JSON.stringify(order));
            this.updateRows(cx);
          }
        }
      });
  }

  row(row, t, collapsed) {
    const { title, status, project, folder, machine, notify } = row;
    const pic = spaceAvatar(project ?? { name: "Без проекта", machine, folder }, t);
    const active = Boolean(row.terminal?.focused);
    const ready = notify && status === "done";
    const model = notify ? modelDescription(row.metrics?.meta) : null;
    const description = [title, project?.name ?? "Без проекта", STATUS_LABELS[status], model].filter(Boolean).join("\n");
    if (collapsed) {
      return h_flex().id(`ag-${row.id}`).h(36).w_full().flex_none().items_center().justify_center().tooltip(description)
        .child(h_flex().relative().size(32).flex_none().rounded(7).items_center().justify_center()
          .when(active, el => el.bg(t.selected))
          .when(row.attention, el => el.bg((ready ? COMPLETION_BLUE : t.blocked) + "26"))
          .hover(el => el.bg(t.hover))
          .child(pic.size(22).text_size(12).tooltip(description))
          .child(h_flex().absolute().right(-1).bottom(-1).size(16).rounded(5).bg(ready ? COMPLETION_BLUE : t.chrome)
            .items_center().justify_center().child(ready
              ? svg("mods/workspace-chrome/check.svg").size(12).text_color(t.chrome) : statusIndicator(t, status, notify))));
    }
    return v_flex().id(`ag-${row.id}`).px(8).pt(6).pb(6).h(notify ? 52 : 32).flex_none().rounded(8).gap(4)
      .when(active && !ready, el => el.bg(t.selected))
      .when(ready, el => el.bg(COMPLETION_BLUE + "30"))
      .hover(s => s.bg(ready ? COMPLETION_BLUE + "3b" : t.hover))
      .child(h_flex().h(18).min_w(0).gap(7).items_center().child(pic)
        .child(div().h(18).line_height("18px").flex_1().min_w(0).truncate()
          .text_color(status === "idle" && !active ? t.muted : t.foreground).tooltip(description).child(title))
        .child(statusIndicator(t, status, notify)))
      .when(notify, el => el.child(sessionDetails(t, row.metrics?.meta, row.metrics?.activity,
        this.clock.value(row.id), row.id)));
  }

  render(cx) {
    const t = theme();
    if (this.menu || this.categoryMenu) return renderCategoryMenu(this, t);
    if (cx) this.queueRefresh(cx);
    const collapsed = narrow();
    return v_flex().size_full().min_h(0).bg(t.chrome).border_t(1).border_color(t.border).text_size(13)
      .id("sessions").on_mouse_move((event, cx) => this.dragTarget(event, null, cx))
      .on_mouse_up("left", (_e, cx) => this.cancelDrag(cx))
      .on_hover((over, cx) => { if (!over) this.cancelDrag(cx); })
      .when(!collapsed, el => el.child(h_flex().id("sessions-title").h(28).flex_none().pl(16).pr(10).items_center()
        .text_size(11).text_color(t.dim).child("Сессии")))
      .child(categorySwitch(this, t, collapsed))
      .child(v_flex().id("ag-list").flex_1().min_h(0).px(collapsed ? 0 : 8).overflow_y_scrollbar()
        .when(!collapsed, el => el.mode("always"))
        .on_mouse_down_out((_e, cx) => this.cancelDrag(cx))
        .when(!collapsed && !this.rows.length, el => el.child(div().px(4).text_size(12).text_color(t.muted)
          .child("В этой категории нет сессий.")))
        .children(this.rows.map(row => this.sortable(this.row(row, t, collapsed), row, t))))
      .when(collapsed, el => el.child(h_flex().h(28).items_center().justify_center()
        .child(div().id("collapse").size(28).flex().items_center().justify_center().rounded(6).text_color(t.dim)
          .hover(s => s.text_color(t.foreground)).on_click(toggleSidebar).tooltip("Развернуть боковую панель")
          .child(svg("mods/workspace-chrome/panel-left.svg").size(15)))));
  }
}
