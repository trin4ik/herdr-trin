import { div } from "gpui-kit";
import { toneColor } from "./risk.js";

// Solid: burnt. Pale: burnt by the reset at the worst pace. The mark is the share of
// the window's time already gone; whatever is burnt past it, ahead of time, is red.
export function quotaBar(t, a, height, id) {
  const known = a?.used != null && a.state !== "unlimited", color = toneColor(t, a?.tone);
  const mark = known && a.elapsed != null && !["expired", "spent"].includes(a.state) ? a.elapsed * 100 : null;
  const ahead = mark != null && a.used > mark;
  const fill = (value, opacity, color) => div().absolute().top(0).left(0).h(height).w(`${Math.min(100, value)}%`).rounded(height / 2).bg(color).opacity(opacity);
  return div().relative().h(height + 4).flex_none().min_w(0)
    .child(div().when(Boolean(id), el => el.id(id)).absolute().top(2).left(0).w("100%").h(height).flex_none().rounded(height / 2).bg(t.hover).overflow_hidden()
      .when(known && a.high > a.used, el => el.child(fill(a.high, 0.3, color)))
      .when(known && a.used > 0, el => el.child(fill(a.used, 1, ahead ? toneColor(t, "bad") : color)))
      // Opaque, so the red underneath shows only past the mark.
      .when(ahead && mark > 0, el => el.child(fill(mark, 1, toneColor(t, "ok")).rounded_tr(0).rounded_br(0))))
    .when(mark != null, el => el.child(div().absolute().top(0)
      .left(`${Math.min(99, mark)}%`).w(2).h(height + 4).rounded(1).bg(t.foreground).opacity(0.8)));
}
