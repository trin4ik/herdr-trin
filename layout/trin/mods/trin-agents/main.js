// Native Sessions sidebar: render prepared rows and dispatch user actions.
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { terminals, panes, spaces, machines, focused, run, notify, theme, shared, setShared, setAgentOrder,
  setBadge, layout, checking, nextCommand, props, openOverlay, closeOverlay, window } from "herdr";
import { bindTerminals } from "./binding.js";
import { buildSessions, LISTS, openingSpace, PendingOpens, projectFor, sameProjection, SESSIONS_KEY } from "./sessions.js";
import { bridgeRequest, SessionFeed } from "./feed.js";
import { WorkingClock } from "./metrics.js";
import { modelDescription, spaceAvatar, statusIndicator, sessionDetails } from "./appearance.js";
import { parseOrder, orderedSessions, moveSession } from "./order.js";

const ORDER_KEY = "sessions.order";
const DRAG_THRESHOLD = 4;
const COMPLETION_BLUE = "#3b82f6";
const STATUS_LABELS = { working: "В работе", idle: "Ожидает", done: "Готово", blocked: "Нужно ваше действие", failed: "Ошибка" };
const projectState = () => shared("trin.projects.v1");
const CLOSE_GRACE = 30000;
const closeCommand = target => `trin-agents.close-session--${encodeURIComponent(JSON.stringify(target))}`;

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
    if (this.menu) {
      this.menuFocus = cx.focus_handle();
      this.menuFocus.focus();
      return;
    }
    this.list = "work";
    this.closing = new Map();
    this.order = parseOrder(localStorage.getItem(ORDER_KEY) ?? localStorage.getItem("pins"));
    this.lastActiveSpaces = new Map();
    this.opening = new PendingOpens();
    this.clock = new WorkingClock();
    this.data = [];
    this.rows = [];
    this.counts = { work: 0, background: 0 };
    this.live = !checking();
    if (!this.live) return;
    this.feed = new SessionFeed(cx => this.refresh(cx, true));
    this.refresh(cx, true);
    cx.spawn(async cx => {
      while (!this.closed) {
        const command = await nextCommand();
        if (this.closed) return;
        if (command === "show-working") this.chooseList("work", cx);
        if (command === "show-background") this.chooseList("background", cx);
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
    const signature = JSON.stringify([hosts, bindings.all, projects]);
    const topologyChanged = signature !== this.topology;
    if (topologyChanged) {
      this.topology = signature;
      this.feed.sync(hosts, bindings, cx, projects);
    }
    if (topologyChanged || fromBridge) this.applySnapshot(bindings, projects, now, cx);
    this.syncClock(now, cx);
  }

  // A close is shown at once; the server snapshot confirms it a moment later.
  snapshots(now) {
    if (!this.closing.size) return this.feed.snapshots;
    const result = new Map();
    for (const [machine, sessions] of this.feed.snapshots) {
      result.set(machine, sessions.map(session => {
        const pending = this.closing.get(`${machine ?? ""}/${session.id}`);
        if (!pending) return session;
        const closed = session.metadata?.herdr?.owner === session.id ? session.metadata.herdr.closed : null;
        if (now > pending.until || closed >= pending.closed) {
          this.closing.delete(`${machine ?? ""}/${session.id}`);
          return session;
        }
        const time = session.running ? session.time : { ...session.time, viewed: session.time?.idle };
        return { ...session, time, metadata: { herdr: { owner: session.id, closed: pending.closed } } };
      }));
    }
    return result;
  }

  applySnapshot(bindings, projects, now, cx) {
    const { rows, projection } = buildSessions(this.snapshots(now), bindings, projects, now, this.feed.paths);
    if (!sameProjection(projection, shared(SESSIONS_KEY))) setShared(SESSIONS_KEY, projection);
    const signature = JSON.stringify(rows);
    if (this.dataSignature !== signature) {
      this.dataSignature = signature;
      this.data = rows;
      this.counts = { work: 0, background: 0 };
      for (const row of rows) this.counts[row.list]++;
      this.backgroundRunning = rows.some(row => row.list === "background" && row.status === "working");
      const attention = rows.filter(row => row.attention).length;
      const badge = attention ? String(attention) : null;
      if (this.badge !== badge) {
        this.badge = badge;
        setBadge(badge);
      }
      this.notifying = rows.filter(row => row.notify);
      this.updateRows(cx);
    }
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
    this.rows = orderedSessions(this.data.filter(row => row.list === this.list), this.order);
    if (this.drag && !this.rows.some(row => row.id === this.drag.id)) this.drag = null;
    const order = this.rows.map(row => row.terminal?.address).filter(Boolean);
    const signature = JSON.stringify(order);
    if (this.agentOrder !== signature) {
      this.agentOrder = signature;
      setAgentOrder(order);
    }
    cx.notify();
  }

  chooseList(list, cx) {
    if (list === this.list || !LISTS.some(item => item.id === list)) return;
    this.list = list;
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
    // Opened again: it belongs to Work, even after its tab is later replaced.
    if (row.list === "background") bridgeRequest(machine, { action: "open", sessionID }).catch(() => {});
  }

  // Closing a session closes every tab showing it. Its work goes on on the
  // server; the list shows it in Background until it finishes and is seen.
  dismiss({ machine = null, sessionID }, cx) {
    if (typeof sessionID !== "string") return;
    const id = `${machine ?? ""}/${sessionID}`, now = Date.now();
    const tabs = new Set(currentBindings(spaces()).all
      .filter(binding => binding.machine === machine && binding.sessionID === sessionID && binding.tab).map(binding => binding.tab));
    for (const tab of tabs) run("tab.close", { id: tab });
    if (!this.feed) return;
    this.closing.set(id, { closed: now, until: now + CLOSE_GRACE });
    this.applySnapshot(currentBindings(spaces()), projectState()?.projects ?? [], now, cx);
    cx.spawn(async cx => {
      try {
        await bridgeRequest(machine, { action: "close", sessionID });
      } catch {
        this.closing.delete(id);
        sessionError("Не удалось закрыть сессию.");
        if (!this.closed) this.refresh(cx, true);
      }
    });
  }

  cancelDrag(cx) {
    const redraw = this.drag?.active;
    this.drag = null;
    if (redraw) cx.notify();
  }

  dragTarget(event, id, cx) {
    const drag = this.drag;
    if (!drag) return;
    const { x, y } = event.position;
    const active = drag.active || Math.hypot(x - drag.start.x, y - drag.start.y) >= DRAG_THRESHOLD;
    const over = active && id !== drag.id ? id : null;
    const after = Boolean(over && event.local_position && event.bounds && event.local_position.y >= event.bounds.height / 2);
    if (active !== drag.active || over !== drag.over || after !== drag.after) {
      Object.assign(drag, { active, over, after });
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
        this.drag = { id, start: event.position, active: false, over: null, after: false };
      })
      .on_mouse_down("right", (_event, cx) => {
        cx.stop_propagation();
        this.cancelDrag(cx);
        openOverlay({ mod: "trin-agents", kind: "popup", width: 200, props: { sessionMenu: {
          machine: row.machine, sessionID: row.sessionID,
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

  renderMenu(t) {
    const close = () => {
      closeOverlay(props().overlay);
      run(closeCommand(this.menu));
    };
    return v_flex().id("session-menu").track_focus(this.menuFocus).p(5).bg(t.popover).text_size(13)
      .on_key_down((e, cx) => {
        if (e.key === "escape") closeOverlay(props().overlay);
        else if (e.key === "enter") close();
        else return;
        cx.stop_propagation();
      })
      .child(h_flex().id("session-close").h(32).px(9).rounded(6).items_center().bg(t.selected).text_color(t.foreground)
        .hover(el => el.bg(t.hover)).cursor_pointer().on_click(close).child("Закрыть"));
  }

  listSwitch(t, collapsed) {
    const label = ({ id, name }) => `${name} ${this.counts[id]}`;
    const spinner = size => svg("mods/workspace-chrome/spinner.svg").size(size).flex_none().text_color(t.working).spin(900);
    if (collapsed) {
      const other = LISTS.find(item => item.id !== this.list), current = LISTS.find(item => item.id === this.list);
      const tip = `${label(current)}\nЩелчок — ${label(other)}`;
      return h_flex().h(32).flex_none().items_center().justify_center()
        .child(h_flex().id("sessions-switch-mode").size(28).gap(2).rounded(5).items_center().justify_center().cursor_pointer()
          .text_size(11).text_color(t.muted).font_semibold()
          .when(this.list !== "work", el => el.bg(t.selected).text_color(t.foreground)).hover(el => el.bg(t.hover))
          .tooltip(tip).accessibility_label(tip)
          .on_click((_e, cx) => this.chooseList(other.id, cx))
          .child(current.name[0])
          .when(this.backgroundRunning, el => el.child(spinner(9))));
    }
    const pill = item => {
      const selected = item.id === this.list;
      return h_flex().id(`sessions-${item.id}`).h(26).flex_1().min_w(0).px(4).gap(3).rounded(5)
        .items_center().justify_center().cursor_pointer().text_color(selected ? t.foreground : t.muted)
        .when(selected, el => el.bg(t.selected).font_semibold())
        .when(!selected, el => el.hover(s => s.bg(t.hover)))
        .accessibility_label(label(item))
        .on_click((_e, cx) => this.chooseList(item.id, cx))
        .child(div().min_w(0).truncate().child(label(item)))
        .when(item.id === "background" && this.backgroundRunning, el => el.child(spinner(10)));
    };
    return h_flex().w_full().px(8).pb(5).gap(4).flex_none().text_size(11).children(LISTS.map(pill));
  }

  render(cx) {
    const t = theme();
    if (this.menu) return this.renderMenu(t);
    if (cx) this.queueRefresh(cx);
    const collapsed = narrow();
    return v_flex().size_full().min_h(0).bg(t.chrome).border_t(1).border_color(t.border).text_size(13)
      .id("sessions").on_mouse_move((event, cx) => this.dragTarget(event, null, cx))
      .on_mouse_up("left", (_e, cx) => this.cancelDrag(cx))
      .on_hover((over, cx) => { if (!over) this.cancelDrag(cx); })
      .when(!collapsed, el => el.child(h_flex().id("sessions-title").h(28).flex_none().pl(16).pr(10).items_center()
        .text_size(11).text_color(t.dim).child("Сессии")))
      .child(this.listSwitch(t, collapsed))
      .child(v_flex().id("ag-list").flex_1().min_h(0).px(collapsed ? 0 : 8).overflow_y_scrollbar()
        .when(!collapsed, el => el.mode("always"))
        .on_mouse_down_out((_e, cx) => this.cancelDrag(cx))
        .when(!collapsed && !this.rows.length, el => el.child(div().px(4).text_size(12).text_color(t.muted)
          .child(this.list === "work" ? "Нет рабочих сессий." : "Нет фоновых сессий.")))
        .children(this.rows.map(row => this.sortable(this.row(row, t, collapsed), row, t))))
      .when(collapsed, el => el.child(h_flex().h(28).items_center().justify_center()
        .child(div().id("collapse").size(28).flex().items_center().justify_center().rounded(6).text_color(t.dim)
          .hover(s => s.text_color(t.foreground)).on_click(toggleSidebar).tooltip("Развернуть боковую панель")
          .child(svg("mods/workspace-chrome/panel-left.svg").size(15)))));
  }
}
