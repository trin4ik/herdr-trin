import { div } from "gpui-kit";
import { v_flex, h_flex, Button, InputState, Input } from "gpui-base";
import { closeOverlay, machines, props, shared, theme } from "herdr";
import { categoryMachine, machineReady, STORAGE_MACHINE_KEY } from "./categories.js";
import { writeCategory } from "./category-store.js";
import { freshID } from "./data.js";

export function initCategoryForm(view, cx, config = props()) {
  view.categoryForm = config;
  const { category, remove } = config;
  view.categoryID = category?.id ?? `cat-${freshID()}`;
  view.notifyCategory = category?.notify ?? false;
  view.formFocus = cx.focus_handle();
  if (remove) { view.formFocus.focus(); return; }
  view.name = InputState.new({ value: category?.name ?? "", placeholder: "Например, Автоматизация" });
  view.emoji = InputState.new({ value: category?.emoji ?? "", placeholder: "Необязательно" });
  view.name.on("submit", (_e, cx) => save(view, cx));
  view.emoji.on("submit", (_e, cx) => save(view, cx));
  view.name.focus();
}

function save(view, cx) {
  if (view.saving) return;
  const { category, remove, overlay, machine } = view.categoryForm, hosts = machines();
  const name = view.name?.value().trim(), emoji = view.emoji?.value().trim();
  if (!remove && (!name || name.length > 96 || emoji.length > 32)) {
    view.formError = !name ? "Введите название." : "Название — до 96 знаков, эмодзи — до 32.";
    cx.notify();
    return;
  }
  if (machine !== categoryMachine(hosts, shared(STORAGE_MACHINE_KEY)?.machine) || !machineReady(hosts, machine)) {
    view.formError = "Выбранное хранилище изменилось или недоступно.";
    cx.notify();
    return;
  }
  view.formError = null;
  view.saving = true;
  cx.notify();
  cx.spawn(async cx => {
    try {
      await writeCategory(machine, view.categoryID, remove ? null : { name, emoji, notify: view.notifyCategory }, !category);
      if (!view.closed) closeOverlay(overlay);
    } catch (error) {
      if (!view.closed) view.formError = String(error.message ?? error);
    } finally {
      view.saving = false;
      if (!view.closed) cx.notify();
    }
  });
}

export function renderCategoryForm(view) {
  const t = theme(), { category, remove, overlay } = view.categoryForm;
  const button = (id, label, action, primary = false) => Button.new(id).h(34).px(14).flex_none().rounded(6)
    .bg(primary ? t.solid : t.raised).text_color(primary ? t.solid_foreground : t.foreground)
    .cursor_pointer().hover(el => el.opacity(0.88)).on_click((_e, cx) => action(cx)).child(label);
  const field = (state, id, label) => v_flex().gap(4).flex_none()
    .child(div().text_color(t.muted).child(label))
    .child(Input.new(state).id(id).h(34).px(9).w_full().rounded(6).border(1).border_color(t.input)
      .bg(t.background).text_color(t.foreground).accessibility_label(label));
  return v_flex().id("category-form").track_focus(view.formFocus).w_full().p(16).gap(12).bg(t.popover)
    .text_color(t.foreground).text_size(13)
    .on_key_down((e, cx) => {
      if (e.key !== "escape") return;
      closeOverlay(overlay);
      cx.stop_propagation();
    })
    .child(div().text_size(16).font_semibold().child(remove ? `Удалить «${category.name}»?`
      : category ? "Изменить категорию" : "Новая категория"))
    .when(remove, el => el.child(div().text_color(t.muted)
      .child("Её сессии будут показаны в «Фоновых». Сами сессии сохранятся.")))
    .when(!remove, el => el.child(field(view.name, "category-name", "Название"))
      .child(field(view.emoji, "category-emoji", "Эмодзи"))
      .when(Boolean(category), footer => footer.child(div().min_w(0).truncate().text_color(t.muted)
        .tooltip(category.id).child(`ID для автоматизации: ${category.id}`)))
      .child(button("category-notify", `Тревожить меня: ${view.notifyCategory ? "да" : "нет"}`, cx => {
        view.notifyCategory = !view.notifyCategory;
        cx.notify();
      }).disabled(view.saving)))
    .when(Boolean(view.formError), el => el.child(div().text_color(t.blocked).child(view.formError)))
    .child(h_flex().gap(8).justify_end()
      .child(button("category-cancel", "Отмена", () => closeOverlay(overlay)))
      .child(button("category-save", view.saving ? "Сохраняем…" : remove ? "Удалить" : "Сохранить",
        cx => save(view, cx), true).disabled(view.saving)));
}
