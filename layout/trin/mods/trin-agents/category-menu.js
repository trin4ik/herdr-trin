import { div } from "gpui-kit";
import { h_flex, v_flex, ScrollHandle } from "gpui-base";
import { closeOverlay, machines, openOverlay, props, run, setShared } from "herdr";
import { categoryLabel, moveTargets, STORAGE_MACHINE_KEY } from "./categories.js";

const close = () => closeOverlay(props().overlay);
const machineName = machine => machine ?? "Этот компьютер";
const entry = (id, label, action, enabled = true) => ({ id, label, action, enabled });

export function initCategoryMenu(view, cx) {
  view.menuFocus = cx.focus_handle();
  view.menuFocus.focus();
  view.menuScroll = ScrollHandle.new();
  view.menuAt = 0;
}

function go(view, page, cx, category) {
  view.menuPage = page;
  view.menuCategory = category;
  view.menuAt = 0;
  view.menuScroll.scroll_to_item(0);
  cx.notify();
}

function form(machine, category, remove = false) {
  close();
  openOverlay({ mod: "trin-projects", kind: "dialog", width: 385, props: {
    surface: "category-form", machine, ...(category ? { category } : {}), remove,
  } });
}

function categoryEntries(view) {
  const { custom, storage, readyMachines, automatic } = view.categoryMenu;
  const available = storage.status === "ready";
  const back = entry("back", "← Категории", cx => go(view, null, cx));
  if (view.menuPage === "storage") {
    const choose = preference => { setShared(STORAGE_MACHINE_KEY, preference); close(); };
    return [back, entry("automatic", `${automatic ? "✓ " : ""}Автоматически`, () => choose(null)),
      ...readyMachines.map((machine, i) => entry(`machine-${i}`,
        `${!automatic && machine === storage.machine ? "✓ " : ""}${machineName(machine)}`, () => choose({ machine })))];
  }
  if (view.menuPage === "manage") {
    return [back, ...custom.map(category => entry(`manage-${category.id}`, `${categoryLabel(category)} →`,
      cx => go(view, "edit", cx, category)))];
  }
  if (view.menuPage === "edit") {
    return [entry("back", "← Настроить категории", cx => go(view, "manage", cx)),
      entry("edit", "Изменить…", () => form(storage.machine, view.menuCategory), available),
      entry("remove", "Удалить…", () => form(storage.machine, view.menuCategory, true), available)];
  }
  return [
    ...custom.map(category => entry(`choose-${category.id}`, `${categoryLabel(category)} ${category.count}`, () => {
      close();
      run(`trin-agents.show-category--${category.id}`);
    })),
    entry("new-category", "Новая категория…", () => form(storage.machine), available),
    ...(custom.length ? [entry("manage", "Настроить категории →", cx => go(view, "manage", cx))] : []),
    entry("storage", `Где хранить категории: ${machineName(storage.machine)} →`, cx => go(view, "storage", cx)),
    ...(available ? [] : [entry("storage-status", storage.status === "loading"
      ? "Загружаем категории…" : "Хранилище пока недоступно", null, false)]),
  ];
}

function sessionEntries(view) {
  if (view.menuPage !== "move") return [
    entry("close", "Закрыть", cx => view.closeSession(cx)),
    entry("move", "Перенести в →", cx => go(view, "move", cx)),
  ];
  return [
    entry("back", "← Сессия", cx => go(view, null, cx)),
    ...moveTargets(view.menu, view.menu.categories).map(category =>
      entry(`move-${category.id}`, categoryLabel(category), cx => view.moveCategory(view.menu, category.id, cx, true))),
  ];
}

export function openCategoryMenu(categories, counts, storage, preference) {
  openOverlay({ mod: "trin-agents", kind: "popup", width: 320, props: { categoryMenu: {
    custom: categories.map(category => ({ ...category, count: counts.get(category.id) ?? 0 })),
    storage: { machine: storage?.machine ?? null, status: storage?.status },
    readyMachines: machines().filter(machine => machine.layout === "ready").map(machine => machine.name),
    automatic: !preference,
  } } });
}

export function renderCategoryMenu(view, t) {
  const entries = view.menu ? sessionEntries(view) : categoryEntries(view);
  const active = i => entries[i].enabled && !view.moving;
  const item = ({ id, label, action }, i) => h_flex().id(`menu-${id}`).h(32).flex_none().min_w(0).px(9)
    .rounded(6).items_center().text_color(active(i) ? t.foreground : t.muted)
    .when(i === view.menuAt && active(i), el => el.bg(t.selected))
    .when(active(i), el => el.hover(s => s.bg(t.hover)).cursor_pointer().on_click((_e, cx) => action(cx)))
    .tooltip(label).child(div().min_w(0).truncate().child(label));
  return v_flex().id("category-menu").track_focus(view.menuFocus).p(5).gap(2).max_h(320).bg(t.popover).text_size(13)
    .overflow_y_scroll().track_scroll(view.menuScroll)
    .on_key_down((e, cx) => {
      if (e.key === "escape") close();
      else if ((e.key === "down" || e.key === "up") && !view.moving) {
        const step = e.key === "down" ? 1 : entries.length - 1;
        for (let count = 0; count < entries.length; count++) {
          view.menuAt = (view.menuAt + step) % entries.length;
          if (active(view.menuAt)) break;
        }
        view.menuScroll.scroll_to_item(view.menuAt);
        cx.notify();
      } else if (e.key === "enter" && active(view.menuAt)) entries[view.menuAt].action(cx);
      else return;
      cx.stop_propagation();
    })
    .children(view.moving ? [div().h(32).px(9).flex().items_center().text_color(t.muted).child("Выполняем…")] : entries.map(item));
}
