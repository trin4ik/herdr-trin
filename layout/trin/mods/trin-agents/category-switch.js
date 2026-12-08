import { div, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import { shared } from "herdr";
import { BUILTINS, categoryLabel, STORAGE_MACHINE_KEY } from "./categories.js";
import { openCategoryMenu } from "./category-menu.js";

const spinner = (t, size) => svg("mods/workspace-chrome/spinner.svg").size(size).flex_none().text_color(t.working).spin(900);

export function categorySwitch(view, t, collapsed) {
  const { counts, running } = view.stats;
  const count = id => counts.get(id) ?? 0;
  const label = category => `${categoryLabel(category)} ${count(category.id)}`;
  const at = view.categories.findIndex(category => category.id === view.category);
  if (collapsed) {
    const current = view.categories[Math.max(at, 0)];
    const labelWithStatus = category => `${label(category)}${running.has(category.id) ? " · в работе" : ""}`;
    const tip = [labelWithStatus(current), "Следующая категория — щелчок",
      ...view.categories.filter(category => category !== current).map(labelWithStatus)].join("\n");
    return h_flex().h(32).flex_none().items_center().justify_center()
      .child(h_flex().id("sessions-switch-mode").size(28).gap(2).rounded(5).items_center().justify_center().cursor_pointer()
        .text_size(11).text_color(t.muted).font_semibold()
        .when(current.id !== "work", el => el.bg(t.selected).text_color(t.foreground)).hover(el => el.bg(t.hover))
        .tooltip(tip).accessibility_label(tip)
        .on_click((_e, cx) => view.chooseCategory(view.categories[(at + 1) % view.categories.length].id, cx))
        .child(current.emoji || [...current.name][0].toUpperCase())
        .when(running.size > 0, el => el.child(spinner(t, 9))));
  }
  const custom = view.categories.slice(BUILTINS.length);
  // Keep the chosen custom category available as a drop target even when a
  // built-in category is being viewed.
  const shown = [...BUILTINS, ...custom.filter(category => category.id === view.customCategory)];
  const pill = category => {
    const { id } = category, selected = id === view.category, drop = view.drag?.to === id;
    return h_flex().id(`sessions-${id}`).h(26).flex_1().min_w(0).px(4).gap(3).rounded(5)
      .items_center().justify_center().cursor_pointer().text_color(selected || drop ? t.foreground : t.muted)
      .when(selected || drop, el => el.bg(t.selected))
      .when(selected, el => el.font_semibold())
      .when(!selected && !drop, el => el.hover(s => s.bg(t.hover)))
      .tooltip(label(category)).accessibility_label(label(category))
      .on_click((_e, cx) => view.chooseCategory(id, cx))
      .on_mouse_move((event, cx) => {
        if (!view.drag) return;
        cx.stop_propagation();
        view.dragTarget(event, null, cx, id);
      })
      .on_mouse_up("left", (event, cx) => {
        if (!view.drag) return;
        cx.stop_propagation();
        view.dragTarget(event, null, cx, id);
        const { id: source, to } = view.drag;
        view.cancelDrag(cx);
        if (to === id) view.moveCategory(view.rows.find(row => row.id === source), id, cx);
      })
      .child(div().min_w(0).truncate().child(categoryLabel(category)))
      .child(div().flex_none().child(String(count(id))))
      .when(running.has(id), el => el.child(spinner(t, 10)));
  };
  return h_flex().w_full().px(8).pb(5).gap(4).flex_none().text_size(11)
    .children(shown.map(pill))
    .child(h_flex().id("sessions-category-menu").h(26).w(24).flex_none().rounded(5).items_center().justify_center()
      .text_size(14).text_color(t.muted).hover(el => el.bg(t.hover).text_color(t.foreground)).cursor_pointer()
      .tooltip("Категории сессий").accessibility_label("Категории сессий")
      .on_click(() => openCategoryMenu(custom, counts, view.categoryStorage, shared(STORAGE_MACHINE_KEY)))
      .child("⋯"));
}
