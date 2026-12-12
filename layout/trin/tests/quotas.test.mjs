import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import test from "node:test";
// Tests must work in the public checkout without the private design gallery.
import { subscriptions as fixtureSubscriptions, DEMO_NOW as fixtureNow } from "./fixtures/quota-demo.js";
const snapshot = { generatedAt: fixtureNow, subscriptions: fixtureSubscriptions };

const read = file => fs.readFileSync(new URL(`../mods/trin-quotas/${file}`, import.meta.url), "utf8");
const demo = await import("./fixtures/quota-demo.js");
const metrics = await import(`data:text/javascript,${encodeURIComponent(read("metrics.js"))}`);
const order = await import(`data:text/javascript,${encodeURIComponent(read("order.js"))}`);
const risks = await import(`data:text/javascript,${encodeURIComponent(["forecast.js", "metrics.js", "risk.js"]
  .map(file => read(file).replace(/^import .*;\n/gm, "").replace("const RANK = { bad", "const TONE_RANK = { bad").replaceAll("RANK[item.tone] > RANK[worst]", "TONE_RANK[item.tone] > TONE_RANK[worst]")).join("\n"))}`);
const { subscriptions, DEMO_NOW } = demo;

function native() {
  const state = { childNodes: [], attrs: {}, handlers: {} };
  const el = new Proxy(state, { get(target, key) {
    if (key in target) return target[key];
    return (...args) => {
      if (key === "child") state.childNodes.push(args[0]);
      else if (key === "trigger" || key === "content") { state.childNodes.push(args[0]); state.attrs[key] = args; }
      else if (key === "children") state.childNodes.push(...args[0]);
      else if (key === "when") { if (args[0]) args[1](el); }
      else if (key === "on_click") state.handlers.click = args[0];
      else if (key.startsWith("on_mouse_") || key === "on_hover") {
        state.handlers[typeof args[0] === "string" ? `${key}:${args[0]}` : key] = args.at(-1);
      }
      else if (key === "transition") (state.attrs.transitions ??= []).push(args);
      else state.attrs[key] = args;
      return el;
    };
  } });
  return el;
}
function nodes(el) {
  if (!el || typeof el !== "object") return [];
  return [el, ...el.childNodes.flatMap(nodes)];
}
const byID = (root, id) => nodes(root).find(el => el.attrs.id?.[0] === id);
const text = el => !el || typeof el !== "object" ? String(el ?? "") : el.childNodes.map(text).join("");
function fixture(width = 268, viewportHeight, colors = {}, storage = new Map()) {
  const timers = [], writes = [];
  const cx = { notifications: 0, notify() { this.notifications++; }, stop_propagation() {},
    timer: { after(ms, callback) { timers.push({ ms, callback }); } } };
  const context = { View: class {}, div: native, svg: path => native().asset(path), h_flex: native, v_flex: native,
    Popover: { new: id => native().id(id) },
    theme: () => colors, layout: () => ({ id: "sidebar", size: { px: width } }),
    QUOTA_URL: "http://127.0.0.1:8098/v1/quotas", ...metrics, ...risks, ...order,
    localStorage: { getItem: key => storage.get(key), setItem: (key, value) => { storage.set(key, value); writes.push(value); } },
    checking: () => true, QuotaMonitor: class {} };
  if (viewportHeight != null) context.window = { viewport_size: () => ({ width: 800, height: viewportHeight }) };
  const source = read("main.js").replace(/^import .*;\n/gm, "").replace("export default class", "class");
  vm.runInNewContext(read("bar.js").replace(/^import .*;\n/gm, "").replaceAll("export function", "function"), context);
  vm.runInNewContext(read("details.js").replace(/^import .*;\n/gm, "").replaceAll("export function", "function")
    + "\nthis.detailHelpers = { detailsHeight, balanceLabel, apiUsageRow };", context);
  vm.runInNewContext(source + "\nthis.Panel = Quotas;", context);
  const panel = new context.Panel();
  panel.init({}, cx);
  panel.monitor = { subscriptions, error: null, generatedAt: DEMO_NOW, fetchedAt: null, close() {} };
  return { panel, cx, timers, storage, writes, detailHelpers: context.detailHelpers, quotaBar: context.quotaBar };
}

test("native demo preserves base windows/resets with one explicit red palette sample", () => {
  for (const [i, s] of subscriptions.entries()) {
    assert.equal(s.id, snapshot.subscriptions[i].id);
    assert.deepEqual(s.windows.map(({ id, usedPercent, resetsAt }) => ({ id, usedPercent, resetsAt })), snapshot.subscriptions[i].windows.map(({ id, usedPercent, resetsAt }) => ({ id, usedPercent: s.id === "kimi-personal" && id === "five-hour" ? 94 : usedPercent, resetsAt })));
  }
});
test("unknown usage is never zero or a full allowance", () => {
  for (const usedPercent of [null, undefined, NaN, -1, 101, "42"]) {
    assert.equal(metrics.remaining({ usedPercent }), null);
    assert.equal(metrics.usage({ usedPercent }), null);
  }
  assert.equal(metrics.remaining({ usedPercent: 100 }), 0);
  assert.equal(metrics.remaining({ usedPercent: 0 }), 100);
});
test("compact demo reset labels preserve hours within a day", () => {
  assert.equal(metrics.resetLabel(subscriptions[0].windows[0].resetsAt, DEMO_NOW), "↻ 2д 4ч");
  assert.equal(metrics.resetLabel(subscriptions[1].windows[0].resetsAt, DEMO_NOW), "↻ 2ч 18м");
  assert.equal(metrics.resetLabel(null, DEMO_NOW), "↻ —");
  assert.equal(metrics.resetLabel("bad", DEMO_NOW), "↻ —");
  assert.equal(metrics.resetLabel(DEMO_NOW, DEMO_NOW), "↻ ждём");
});
test("absolute dates use Moscow time with day/month/year rollover and explicit input offsets", () => {
  for (const [input, expected] of [
    ["2026-11-04T10:00:00Z", "04.11.2026, 13:00 МСК"],
    ["2026-11-04T13:00:00+03:00", "04.11.2026, 13:00 МСК"],
    ["2026-11-04T05:00:00-05:00", "04.11.2026, 13:00 МСК"],
    ["2026-11-04T22:15:00Z", "05.11.2026, 01:15 МСК"],
    ["2026-01-31T23:30:00Z", "01.02.2026, 02:30 МСК"],
    ["2026-12-31T21:00:00Z", "01.01.2027, 00:00 МСК"],
    ["2026-07-01T10:00:00Z", "01.07.2026, 13:00 МСК"],
  ]) assert.equal(metrics.updatedLabel(input), expected);
});
test("detail dates use Moscow time and wide/rail rows no longer have duplicate tooltips", () => {
  for (const width of [268, 44]) {
    const { panel, cx, timers } = fixture(width), base = subscriptions[0];
    const at = "2026-12-31T22:15:00Z";
    const s = { ...base, observedAt: at, lastAttemptAt: at, nextAttemptAt: at,
      error: { message: "Недоступно" }, windows: [{ ...base.windows[0], startedAt: at, resetsAt: at }] };
    panel.monitor.subscriptions = [s];
    panel.monitor.fetchedAt = at;
    panel.monitor.error = { message: "HTTP 503", at };
    panel.setOpen(s.id, true, cx); timers[0].callback(cx);
    const root = panel.render(), card = byID(root, `quota-details-${s.id}`);
    assert.equal(text(card).split("01.01.2027 · 01:15 МСК").length - 1, 4);
    assert.equal(byID(root, `quota-${s.id}`).attrs.tooltip, undefined);
    const tooltip = metrics.quotaTooltip(s, at, panel.monitor);
    assert.equal(tooltip.split("01.01.2027, 01:15 МСК").length - 1, 5);
    assert.doesNotMatch(text(card) + tooltip, /UTC/);
    assert.equal(s.windows[0].resetsAt, at);
  }
});
test("configured primary window is stable, with a fallback for missing configuration", () => {
  const s = subscriptions[2];
  assert.equal(metrics.primaryWindow(s).id, "five-hour");
  assert.equal(metrics.primaryWindow({ ...s, primaryWindowId: "missing" }).id, "five-hour");
  assert.equal(metrics.primaryWindow({ windows: [] }), undefined);
});
test("row and meter show primary consumption without a duplicate subscription tooltip", () => {
  const { panel } = fixture();
  const root = panel.render();
  assert.equal(text(byID(root, "quota-ollama-personal-usage")), "18%");
  assert.ok(nodes(byID(root, "quota-ollama-personal")).some(el => el.attrs.w?.[0] === "18%"));
  assert.equal(byID(root, "quota-ollama-personal").attrs.tooltip, undefined);
  const tooltip = metrics.quotaTooltip(subscriptions.find(s => s.id === "ollama-personal"), DEMO_NOW);
  assert.ok(tooltip.includes("В строке: 5 часов · расход 18% · осталось 82%"));
  assert.ok(tooltip.includes("Неделя: расход 36% · осталось 64%"));
  assert.ok(tooltip.includes("Месяц: расход 24% · осталось 76% · сброс"));
  assert.equal(text(byID(root, "quota-claude-personal-usage")), "72%");
});
test("providers open details without window selectors or changing the configured primary", () => {
  const { panel } = fixture();
  const root = panel.render();
  assert.equal(nodes(root).some(el => Boolean(el.handlers.click)), false);
  assert.equal(panel.selected, undefined);
  assert.equal(byID(root, "quota-ollama-personal-monthly"), undefined);
  assert.equal(byID(root, "quota-view-mode"), undefined);
});
test("providers keep one 28px line and thin meters; identity/reset live in the disclosure, not a tooltip", () => {
  const { panel } = fixture();
  const root = panel.render();
  for (const s of subscriptions) {
    const row = byID(root, `quota-${s.id}`);
    assert.equal(row.attrs.h[0], 28);
    assert.equal(text(row).includes(s.name), false);
    assert.equal(text(row).includes("↻"), false);
    assert.equal(row.attrs.tooltip, undefined);
    assert.ok(row.attrs.accessibility_label[0].includes(s.name));
    assert.ok(nodes(row).some(el => el.attrs.h?.[0] === 6 && el.attrs.rounded?.[0] === 3));
  }
});
test("HTTP error retains last-good values and identifies success and failure timestamps separately", () => {
  const { panel } = fixture();
  const root = panel.render(), s = subscriptions[3];
  assert.equal(text(byID(root, "quota-kimi-personal-usage")), "94%");
  assert.ok(byID(root, "quota-kimi-personal-error"));
  assert.equal(byID(root, "quota-ollama-personal-error"), undefined);
  const tip = metrics.quotaTooltip(s, DEMO_NOW);
  assert.ok(tip.includes("Ошибка HTTP 503: Service Unavailable"));
  assert.ok(tip.includes("Последнее успешное обновление: 04.11.2026, 12:42 МСК\n\nОшибка HTTP 503"));
  assert.equal(metrics.quotaTooltip(subscriptions[2], DEMO_NOW).includes("\n\n"), false);
  assert.ok(tip.includes("Последнее успешное обновление: 04.11.2026, 12:42 МСК"));
  assert.ok(tip.includes("Последняя попытка: 04.11.2026, 12:59 МСК"));
  assert.ok(tip.includes("Месяц: расход 67% · осталось 33%"));
  assert.ok(tip.includes("могут быть устаревшими"));
});
test("the mod and the quota-hub page share one forecast", () => {
  const page = new URL("../../../quota-hub/internal/httpapi/web/forecast.js", import.meta.url);
  assert.equal(read("forecast.js"), fs.readFileSync(page, "utf8"), "copy forecast.js from quota-hub/internal/httpapi/web");
});

const HOUR = 3600e3, DAY = 24 * HOUR, NOW = Date.parse(DEMO_NOW), iso = at => new Date(at).toISOString();
const palette = { dim: "dim", ansi1: "red", ansi2: "green", ansi3: "yellow", foreground: "ink" };
const quota = (id, seconds, usedPercent, passed, points) => ({ id, label: id, usedPercent, durationSeconds: seconds,
  resetsAt: iso(NOW + (1 - passed) * seconds * 1000), history: points?.map(([ago, used]) => [(NOW - ago) / 1000, used]) ?? null });
const account = (...windows) => ({ id: "a", provider: "openai", name: "A", observedAt: DEMO_NOW, primaryWindowId: windows[0].id, windows });
// Rows read the clock themselves: give them windows of the present.
const present = window => ({ ...window, resetsAt: iso(Date.parse(window.resetsAt) - NOW + Date.now()) });

test("the forecast names a verdict, the moment it runs out and the pace that would last", () => {
  const hot = quota("week", 604800, 80, 0.5, [[3.5 * DAY, 0], [DAY, 60], [0, 80]]), s = account(hot);
  const a = risks.risk(hot, s, DEMO_NOW);
  assert.deepEqual([risks.VERDICTS[a.state], risks.toneColor(palette, a.tone)], ["Не хватит", "red"]);
  assert.deepEqual(risks.riskRows(a, DEMO_NOW).map(row => row.slice(0, 2)), [
    ["Кончится", "чт 13:00 · за 2д 12ч до сброса"], ["Темп", "20% в день · можно 5.7%"]]);
  const calm = quota("week", 604800, 30, 0.5), b = risks.risk(calm, account(calm), DEMO_NOW);
  assert.deepEqual([b.state, risks.riskRows(b, DEMO_NOW)[0][1]], ["enough", "≈ 60%"]);
});
test("points recorded before the current window never count as its pace", () => {
  const w = quota("5h", 18000, 30, 0.5, [[10 * HOUR, 0], [6 * HOUR, 95]]);
  assert.equal(risks.risk(w, account(w), DEMO_NOW).points.length, 0);
});
test("windows without a length or with a passed reset get no invented forecast", () => {
  for (const w of [{ ...quota("x", 604800, 50, 0.5), durationSeconds: null }, quota("week", 604800, 50, 1.1)]) {
    assert.deepEqual(risks.riskRows(risks.risk(w, account(w), DEMO_NOW), DEMO_NOW), []);
  }
});
test("a row reveals a worse window it does not draw, in both sidebar widths", () => {
  const short = present(quota("5h", 18000, 10, 0.5)), week = present(quota("week", 604800, 80, 0.5));
  const live = (...windows) => ({ ...account(...windows), observedAt: iso(Date.now()) }), s = live(short, week);
  for (const narrow of [false, true]) {
    const mark = list => byID(fixture(narrow ? 44 : 268, undefined, palette).panel.row(list, palette, narrow), "quota-a-hidden");
    assert.ok(mark(s));
    assert.equal(mark(s).attrs.bg[0], "red");
    assert.equal(mark(live(short, present(quota("week", 604800, 48, 0.5)))), undefined, "only a window that will not last gets the badge");
    assert.equal(mark(live(week, short)), undefined, "the drawn window already shows the worst state");
  }
});

test("compact percentages are whole numbers without changing precise tooltip values", () => {
  assert.equal(metrics.compactPercent(47.62), "48%");
  assert.equal(metrics.compactPercent(0.06), "0%");
  assert.equal(metrics.compactPercent(null), "—");
  assert.equal(metrics.percent(47.62), "47.62%");
  assert.equal(metrics.percent(0.06), "0.06%");
});
test("empty and full meters mean zero and exhausted usage, with explicit balanced spacing", () => {
  const { panel, quotaBar } = fixture();
  const track = used => { const w = quota("week", 604800, used, 0.5); return quotaBar({}, risks.risk(w, account(w), DEMO_NOW), 6).childNodes; };
  assert.equal(track(0)[0].childNodes.length, 0);
  assert.equal(track(100)[0].childNodes[0].attrs.w[0], "100%");
  assert.equal(track(100).length, 1, "a spent window needs no time mark");
  const [bar, mark] = track(30);
  assert.deepEqual(bar.childNodes.map(el => el.attrs.w[0]), ["60%", "30%"]);
  assert.equal(mark.attrs.left[0], "50%");
  const colors = { ansi1: "red", ansi2: "green" }, hot = quota("week", 604800, 80, 0.5);
  const fills = quotaBar(colors, risks.risk(hot, account(hot), DEMO_NOW), 6).childNodes[0].childNodes;
  assert.deepEqual(fills.slice(-2).map(el => [el.attrs.w[0], el.attrs.bg[0]]), [["80%", "red"], ["50%", "green"]], "red only past the mark");
  const value = metrics.usage({ usedPercent: 59.5 });
  assert.equal(value + metrics.remaining({ usedPercent: 59.5 }), 100);
  const row = byID(panel.render(), "quota-ollama-personal");
  assert.equal(panel.render().attrs.pb[0], 8);
  assert.equal(row.childNodes[0].attrs.mr[0], 12);
  assert.equal(row.attrs.px[0], 16);
  assert.equal(row.childNodes[1].attrs.mr[0], 12);
  assert.ok(row.childNodes[2].attrs.text_right);
  assert.equal(row.childNodes[2].attrs.w, undefined);
});
test("missing timestamps and HTTP failure without history do not invent successful updates or zero usage", () => {
  for (const value of [null, undefined, "invalid"]) assert.equal(metrics.updatedLabel(value), "неизвестно");
  const tip = metrics.quotaTooltip({ ...subscriptions[3], observedAt: null,
    windows: [{ ...subscriptions[3].windows[0], usedPercent: null }], error: { message: "Недоступно" } }, DEMO_NOW);
  assert.ok(tip.includes("Последнее успешное обновление: неизвестно"));
  assert.ok(tip.includes("Данные недоступны; остаток неизвестен"));
  assert.ok(tip.includes("осталось —"));
  assert.equal(tip.includes("осталось 0%"), false);
});
test("rail retains four identifiable providers without demo or wide controls", () => {
  const { panel } = fixture(44);
  const root = panel.render();
  assert.equal(text(root).includes("Демо"), false);
  assert.equal(byID(root, "quota-view-mode"), undefined);
  for (const s of subscriptions) assert.ok(byID(root, `quota-${s.id}`).attrs.accessibility_label[0].includes(s.name));
  assert.equal(text(root).includes("%"), true);
  assert.equal(text(root).includes("Подписки"), false);
  for (const s of subscriptions) {
    const row = byID(root, `quota-${s.id}`);
    assert.equal(row.attrs.h[0], 34);
    const label = byID(row, `quota-${s.id}-usage`);
    assert.equal(text(label), metrics.compactPercent(metrics.usage(metrics.primaryWindow(s))));
    assert.equal(text(label), text(byID(fixture().panel.render(), `quota-${s.id}-usage`)));
    assert.equal(label.attrs.absolute, undefined);
    assert.equal(label.attrs.bg, undefined);
    assert.equal(row.childNodes[1], label);
    assert.equal(row.childNodes[0].attrs.size[0], 22);
    assert.equal(row.attrs.tooltip, undefined);
  }
});
test("rail unknown usage is a dash, not a fabricated zero", () => {
  const { panel } = fixture(44);
  const subscription = { ...subscriptions[0], windows: [] };
  assert.equal(text(byID(panel.row(subscription, {}, true), `quota-${subscription.id}-usage`)), "—");
});
test("rail and wide rows agree for unused, exhausted and fractional quotas including percent sign", () => {
  const { panel } = fixture();
  for (const value of [0, 100, 47.62]) {
    const s = { ...subscriptions[0], windows: [{ ...subscriptions[0].windows[0], usedPercent: value }] };
    for (const narrow of [false, true]) {
      assert.equal(text(byID(panel.row(s, {}, narrow), `quota-${s.id}-usage`)), metrics.compactPercent(value));
    }
  }
});
test("rail has balanced outer breathing room and explicit gaps without changing the wide layout", () => {
  const compact = fixture(44).panel.render(), wide = fixture(268).panel.render();
  assert.equal(compact.attrs.pt[0], 10);
  assert.equal(compact.attrs.pb[0], 9);
  assert.ok(nodes(compact).some(el => el.attrs.gap?.[0] === 8));
  assert.equal(wide.attrs.pt[0], 0);
  assert.equal(wide.attrs.pb[0], 8);
});

const mouse = (y, local = 4, height = 28) => ({ position: { x: 12, y },
  local_position: { x: 12, y: local }, bounds: { width: 200, height } });
const rowIds = panel => byID(panel.render(), "quota-list").childNodes
  .map(popover => popover.attrs.id[0].slice("quota-disclosure-".length));

test("drag sorts rows before and after the target, shows a line, and persists in both sidebar widths", () => {
  for (const [width, height] of [[268, 28], [44, 34]]) {
    const { panel, cx, storage, writes } = fixture(width);
    const [a, b, c, d] = rowIds(panel);
    const row = id => byID(panel.render(), `quota-${id}`);
    const drop = (from, to, after) => {
      row(from).handlers["on_mouse_down:left"](mouse(10), cx);
      assert.equal(panel.expanded, null);
      const event = mouse(70, after ? height - 4 : 4, height);
      row(to).handlers.on_mouse_move(event, cx);
      const line = byID(row(to), `quota-drop-${to}`);
      assert.equal(line.attrs[after ? "bottom" : "top"][0], 0);
      assert.equal(row(from).attrs.opacity[0], 0.5);
      row(to).handlers["on_mouse_up:left"](event, cx);
      assert.equal(panel.expanded, null);
      assert.equal(panel.drag, null);
      assert.equal(byID(row(to), `quota-drop-${to}`), undefined);
    };
    drop(a, d, true);
    assert.deepEqual(rowIds(panel), [b, c, d, a]);
    drop(a, c, false);
    assert.deepEqual(rowIds(panel), [b, a, c, d]);
    assert.equal(writes.length, 2);
    assert.deepEqual(rowIds(fixture(width, undefined, {}, storage).panel), [b, a, c, d]);
  }
});

test("a click opens or closes the same details without writing a subscription order", () => {
  const { panel, cx, timers, writes } = fixture();
  const [id] = rowIds(panel);
  const row = () => byID(panel.render(), `quota-${id}`);
  for (const open of [true, false]) {
    row().handlers["on_mouse_down:left"](mouse(10), cx);
    assert.equal(panel.expanded, open ? null : id, "the press itself does not toggle details");
    row().handlers.on_mouse_move(mouse(12), cx);
    row().handlers["on_mouse_up:left"](mouse(12), cx);
    timers.at(-1).callback(cx);
    assert.equal(panel.expanded, open ? id : null);
    assert.deepEqual(writes, []);
  }
});

test("drag cancellation and no-op drops do not write or open details", () => {
  for (const cancel of ["outside", "gap", "removed-source", "removed-target", "same-position"]) {
    const { panel, cx, writes } = fixture();
    const [a, b] = rowIds(panel);
    const row = id => byID(panel.render(), `quota-${id}`);
    row(a).handlers["on_mouse_down:left"](mouse(10), cx);
    row(b).handlers.on_mouse_move(mouse(44), cx);
    const list = byID(panel.render(), "quota-list"), release = row(b).handlers["on_mouse_up:left"];
    if (cancel === "outside") list.handlers.on_hover(false, cx);
    if (cancel === "gap") list.handlers["on_mouse_up:left"](mouse(40), cx);
    if (cancel === "removed-source" || cancel === "removed-target") {
      panel.monitor.subscriptions = panel.monitor.subscriptions.filter(s => s.id !== (cancel === "removed-source" ? a : b));
      panel.render();
    }
    release(mouse(44), cx);
    assert.equal(panel.expanded, null, cancel);
    assert.equal(panel.drag, null, cancel);
    assert.deepEqual(writes, [], cancel);
  }
});

test("manual order survives missing rows and appends new rows in their service order", () => {
  const { panel } = fixture();
  const [a, b, c, d] = rowIds(panel), e = { id: "new-1" }, f = { id: "new-2" };
  panel.order = order.parseOrder(JSON.stringify([c, d, a, b, null, d, {}, ""]));
  assert.deepEqual(order.parseOrder("{broken"), []);
  assert.deepEqual(panel.order, [c, d, a, b]);
  const withoutD = [...subscriptions.filter(s => s.id !== d), e, f];
  assert.deepEqual(order.orderedSubscriptions(withoutD, panel.order).map(s => s.id), [c, a, b, e.id, f.id]);
  const moved = order.moveSubscription(withoutD, panel.order, b, c, false);
  assert.deepEqual(order.orderedSubscriptions([...subscriptions, e, f], moved).map(s => s.id), [b, d, c, a, e.id, f.id]);
  assert.deepEqual(subscriptions.map(s => s.id), [a, b, c, d], "monitor snapshot remains unchanged");
});

test("runtime has one minute polling and no demo dependency or provider collection", () => {
  const source = read("main.js");
  assert.doesNotMatch(source, /demo\.js|DEMO_NOW|ДЕМО|setInterval|setTimeout/);
  assert.doesNotMatch(read("mod.json"), /демо/i);
  assert.match(source, /cx\.timer\.every\(REFRESH_MS/);
  assert.match(read("monitor.js"), /REFRESH_MS = 60000/);
  assert.match(read("transport.js"), /--max-time", "15"/);
  assert.match(read("transport.js"), /http:\/\/127\.0\.0\.1:8098\/v1\/quotas/);
  assert.doesNotMatch(read("transport.js"), /quota\.trin\.box/);
});

test("native provider press opens one bounded animated detail card without changing the summary", () => {
  const { panel, cx, timers } = fixture();
  const root = panel.render(), id = subscriptions[0].id;
  assert.equal(byID(root, `quota-details-${id}`), undefined);
  byID(root, `quota-disclosure-${id}`).attrs.on_open_change[0](true, cx);
  assert.equal(panel.expanded, id);
  assert.equal(panel.revealed, null);
  let card = byID(panel.render(), `quota-details-${id}`);
  assert.equal(card.attrs.h[0], 0);
  assert.equal(timers[0].ms, 16);
  timers[0].callback(cx);
  card = byID(panel.render(), `quota-details-${id}`);
  assert.ok(card.attrs.h[0] > 0 && card.attrs.h[0] <= 600);
  assert.equal(card.attrs.w[0], 344);
  assert.equal(card.attrs.transitions[0][0], "height");
  assert.equal(card.attrs.transitions[0][1].duration, 220);
  assert.equal(text(byID(panel.render(), `quota-${id}-usage`)), text(byID(root, `quota-${id}-usage`)));
});

test("disclosure closes smoothly, repeated clicks and switching invalidate late animation callbacks", () => {
  const { panel, cx, timers } = fixture();
  const first = subscriptions[0].id, second = subscriptions[1].id;
  panel.setOpen(first, true, cx);
  panel.setOpen(second, true, cx);
  timers[0].callback(cx);
  assert.equal(panel.revealed, null);
  timers[1].callback(cx);
  assert.equal(panel.revealed, second);
  assert.equal(byID(panel.render(), `quota-details-${first}`), undefined);
  panel.setOpen(second, false, cx);
  assert.equal(panel.expanded, second);
  assert.equal(panel.revealed, null);
  assert.equal(timers[2].ms, 150);
  assert.equal(byID(panel.render(), `quota-details-${second}`).attrs.transitions[0][1].duration, 150);
  panel.setOpen(second, true, cx);
  timers[2].callback(cx);
  assert.equal(panel.expanded, second);
  timers[3].callback(cx);
  assert.equal(panel.revealed, second);
});

test("details show every scoped window and never invent a missing start or duration", () => {
  const { panel, cx, timers } = fixture(), subscription = subscriptions[3];
  panel.setOpen(subscription.id, true, cx); timers[0].callback(cx);
  const card = byID(panel.render(), `quota-details-${subscription.id}`);
  for (const w of subscription.windows) {
    const section = byID(card, `quota-window-${subscription.id}-${w.id}`);
    assert.ok(text(section).includes(w.label));
    assert.ok(text(section).includes(metrics.percent(metrics.usage(w))));
    assert.ok(text(section).includes("Не сообщено"));
  }
  assert.ok(text(card).includes("Время — МСК"));
});

test("open details use the current monitor snapshot, not a frozen copy or a second poll", () => {
  const { panel, cx, timers } = fixture(), first = subscriptions[0];
  panel.setOpen(first.id, true, cx); timers[0].callback(cx);
  panel.monitor.subscriptions = [{ ...first, windows: first.windows.map(w => ({ ...w, usedPercent: 47.62 })) }];
  const card = byID(panel.render(), `quota-details-${first.id}`);
  assert.ok(text(card).includes("47.62%"));
  assert.equal(text(byID(panel.render(), `quota-${first.id}-usage`)), "48%");
});

test("provider removal and close cannot resurrect a detail card through a pending timer", () => {
  const { panel, cx, timers } = fixture(), id = subscriptions[0].id;
  panel.setOpen(id, true, cx);
  panel.monitor.subscriptions = [];
  panel.render(); timers[0].callback(cx);
  assert.equal(panel.expanded, null);
  assert.equal(panel.revealed, null);
  panel.setOpen(id, true, cx);
  panel.close(); timers[1].callback(cx);
  assert.equal(panel.revealed, null);
});

test("rail disclosure preserves 44px summaries and shares the same detail view", () => {
  const { panel, cx, timers } = fixture(44), id = subscriptions[0].id;
  panel.setOpen(id, true, cx); timers[0].callback(cx);
  const root = panel.render();
  assert.equal(byID(root, `quota-${id}`).attrs.h[0], 34);
  assert.equal(byID(root, `quota-disclosure-${id}`).attrs.anchor[0], "bottom_left");
  assert.equal(byID(root, `quota-details-${id}`).attrs.w[0], 344);
});

test("detail warnings and missing usage remain explicit rather than fabricated zero quotas", () => {
  const { panel, cx, timers } = fixture();
  const first = { ...subscriptions[0], windows: [], error: { message: "Авторизация истекла" } };
  panel.monitor.subscriptions = [first];
  panel.setOpen(first.id, true, cx); timers[0].callback(cx);
  const card = byID(panel.render(), `quota-details-${first.id}`);
  assert.ok(text(card).includes("Данные не подтверждены"));
  assert.ok(text(card).includes("Авторизация истекла"));
  assert.ok(text(card).includes("Сервис пока не сообщил лимиты"));
  assert.equal(text(card).includes("Осталось 0%"), false);
});

test("the visible close control uses the same guarded animated collapse", () => {
  const { panel, cx, timers } = fixture(), id = subscriptions[0].id;
  panel.setOpen(id, true, cx); timers[0].callback(cx);
  let stopped = false;
  cx.stop_propagation = () => { stopped = true; };
  byID(panel.render(), `quota-close-${id}`).handlers.click({}, cx);
  assert.equal(stopped, true);
  assert.equal(panel.revealed, null);
  timers[1].callback(cx);
  assert.equal(panel.expanded, null);
});

test("profile header formats reported tiers and makes missing plan explicit without inference", () => {
  assert.equal(metrics.planLabel("prolite"), "Pro Lite");
  assert.equal(metrics.planLabel("MAX"), "Max");
  assert.equal(metrics.planLabel("pro"), "Pro");
  assert.equal(metrics.planLabel("ultra"), "Ultra");
  assert.equal(metrics.planLabel("Custom 20x"), "Custom 20x");
  assert.equal(metrics.planLabel(null), null);
  assert.equal(metrics.planLabel("  "), null);
  const { panel, cx, timers } = fixture(), first = subscriptions[0];
  panel.monitor.subscriptions = [{ ...first, plan: "prolite" }];
  panel.setOpen(first.id, true, cx); timers[0].callback(cx);
  assert.equal(text(byID(panel.render(), `quota-account-${first.id}`)), "Аккаунт не указан, Pro Lite");
  panel.monitor.subscriptions = [{ ...first, plan: null }];
  assert.equal(text(byID(panel.render(), `quota-account-${first.id}`)), "Аккаунт не указан, тариф не указан");
});

test("all provider profiles top-align logo/close and show account email plus reported plan", () => {
  for (const width of [268, 44]) for (const base of subscriptions) {
    const { panel, cx, timers } = fixture(width);
    const s = { ...base, accountEmail: "account@example.test", plan: "pro" };
    panel.monitor.subscriptions = [s]; panel.setOpen(s.id, true, cx); timers[0].callback(cx);
    const root = panel.render(), profile = byID(root, `quota-profile-${s.id}`), account = byID(root, `quota-account-${s.id}`);
    assert.ok(profile.attrs.items_start); assert.equal(profile.attrs.items_center, undefined);
    assert.equal(profile.attrs.py[0], 12); assert.equal(profile.attrs.h[0], 64);
    assert.equal(profile.childNodes[2].attrs.id[0], `quota-close-${s.id}`);
    assert.equal(text(account), "account@example.test, Pro"); assert.ok(account.childNodes[0].attrs.truncate);
    assert.equal(account.attrs.tooltip[0], "account@example.test, Pro");
    assert.equal(byID(root, `quota-plan-${s.id}`), undefined);
    assert.equal(byID(root, `quota-${s.id}`).attrs.tooltip, undefined);
  }
});
test("missing account/plan are explicit and open profiles react to the current snapshot", () => {
  const { panel, cx, timers } = fixture(), s = { ...subscriptions[0], accountEmail: null, plan: null };
  panel.monitor.subscriptions = [s]; panel.setOpen(s.id, true, cx); timers[0].callback(cx);
  assert.equal(text(byID(panel.render(), `quota-account-${s.id}`)), "Аккаунт не указан, тариф не указан");
  panel.monitor.subscriptions = [{ ...s, accountEmail: "new-account@example.test", plan: "max" }];
  assert.equal(text(byID(panel.render(), `quota-account-${s.id}`)), "new-account@example.test, Max");
});
test("profile uses exactly email comma space tier without a separate tariff label", () => {
  for (const [plan, label] of [["pro", "Pro"], ["max", "Max"], ["prolite", "Pro Lite"], [null, "тариф не указан"]]) {
    const { panel, cx, timers } = fixture(), s = { ...subscriptions[0], plan, accountEmail: "account@example.test" };
    panel.monitor.subscriptions = [s]; panel.setOpen(s.id, true, cx); timers[0].callback(cx);
    const root = panel.render(), summary = byID(root, `quota-account-${s.id}`);
    assert.equal(text(summary), `account@example.test, ${label}`);
    assert.equal(summary.attrs.h[0], 16); assert.equal(summary.attrs.accessibility_label[0], text(summary));
    assert.equal(byID(root, `quota-plan-${s.id}`), undefined);
  }
});
test("profile highlights only the known tier in foreground and keeps email/comma muted", () => {
  for (const plan of ["pro", "max", "prolite", null]) {
    const colors = { muted: "muted-email", foreground: "bright-tier" };
    const { panel, cx, timers } = fixture(268, undefined, colors), s = { ...subscriptions[0], accountEmail: "account@example.test", plan };
    panel.monitor.subscriptions = [s]; panel.setOpen(s.id, true, cx); timers[0].callback(cx);
    const row = byID(panel.render(), `quota-account-${s.id}`), tier = byID(row, `quota-tier-${s.id}`);
    assert.equal(row.attrs.text_color[0], colors.muted);
    assert.equal(tier.attrs.text_color[0], plan ? colors.foreground : colors.muted);
    assert.ok(tier.attrs.flex_none); assert.ok(tier.attrs.truncate); assert.equal(tier.attrs.max_w[0], "50%");
    assert.equal(text(row), `account@example.test, ${metrics.planLabel(plan) || "тариф не указан"}`);
    assert.equal(row.attrs.h[0], 16);
  }
});

test("all providers and every window retain an unshrinkable 4px track even with stale/expired notices", () => {
  for (const subscription of subscriptions) {
    const { panel, cx, timers } = fixture();
    const s = { ...subscription, stale: true, windows: subscription.windows.map(w => ({ ...w, resetsAt: "2020-01-01T00:00:00Z" })) };
    panel.monitor.subscriptions = [s];
    panel.setOpen(s.id, true, cx); timers[0].callback(cx);
    const card = byID(panel.render(), `quota-details-${s.id}`);
    for (const w of s.windows) {
      const section = byID(card, `quota-window-${s.id}-${w.id}`), track = byID(section, `quota-track-${s.id}-${w.id}`);
      assert.ok(section.attrs.flex_none);
      assert.ok(track.attrs.flex_none);
      assert.equal(track.attrs.h[0], 4);
      assert.ok(text(section).includes("Срок прошёл"));
    }
    assert.ok(byID(card, `quota-windows-${s.id}`).attrs.overflow_y_scrollbar);
    assert.ok(card.attrs.h[0] <= 600);
  }
});

test("small viewport caps only the card, never its sections or tracks", () => {
  const { panel, cx, timers } = fixture(44, 400), s = subscriptions[3];
  panel.setOpen(s.id, true, cx); timers[0].callback(cx);
  const card = byID(panel.render(), `quota-details-${s.id}`);
  assert.equal(card.attrs.h[0], 376);
  for (const w of s.windows) {
    assert.ok(byID(card, `quota-window-${s.id}-${w.id}`).attrs.h[0] >= 136);
    assert.equal(byID(card, `quota-track-${s.id}-${w.id}`).attrs.h[0], 4);
  }
});

test("balance padding and line heights match the exact content height budget", () => {
  const { panel, cx, timers, detailHelpers } = fixture();
  const first = { ...subscriptions[0], stale: false, staleAfter: "2050-01-01T00:00:00Z", status: "ok", error: null,
    windows: [{ ...subscriptions[0].windows[0], resetsAt: "2050-01-01T00:00:00Z" }],
    balances: [{ label: "Баланс кредитов", value: 62500, unit: "credits" }] };
  panel.monitor.subscriptions = [first];
  panel.setOpen(first.id, true, cx); timers[0].callback(cx);
  const card = byID(panel.render(), `quota-details-${first.id}`), group = byID(card, `quota-balances-${first.id}`);
  assert.equal(group.attrs.py[0], 12);
  assert.ok(group.attrs.flex_none);
  assert.equal(byID(group, `quota-balance-${first.id}-0`).attrs.h[0], 20);
  assert.ok(byID(group, `quota-balance-${first.id}-0`).attrs.flex_none);
  assert.equal(detailHelpers.detailsHeight(first), 64 + 77 + 2 + 137 + 44);
  assert.equal(card.attrs.h[0], detailHelpers.detailsHeight(first));
  assert.ok(text(group).includes("62\u202f500"));
  assert.equal(detailHelpers.balanceLabel({ value: 0, unit: "USD" }), "0 USD");
  assert.equal(detailHelpers.balanceLabel({ value: 1234.56, unit: "USD" }), "1\u202f234.56 USD");
});

test("zero and unknown consumption both keep the track but do not invent a colored fill", () => {
  for (const value of [0, null]) {
    const { panel, cx, timers } = fixture(), base = subscriptions[2];
    const s = { ...base, windows: [{ ...base.windows[0], usedPercent: value, remainingPercent: null }] };
    panel.monitor.subscriptions = [s];
    panel.setOpen(s.id, true, cx); timers[0].callback(cx);
    const section = byID(panel.render(), `quota-window-${s.id}-${s.windows[0].id}`);
    assert.equal(byID(section, `quota-track-${s.id}-${s.windows[0].id}`).childNodes.length, 0);
    assert.ok(text(section).includes(value === 0 ? "0%" : "—"));
  }
});

// --- OpenCode Console -------------------------------------------------------
const data = await import(`data:text/javascript,${encodeURIComponent(read("data.js"))}`);

test("separate Claude instance keeps its own label and no fake percentage", () => {
  const { subscriptions } = data.normalizeSnapshot({ schema_version: 1, generated_at: DEMO_NOW, subscriptions: [
    { id: "claude-primary", provider: "claude", quotas: [] },
    { id: "claude-us", display_name: "Claude US", provider: "claude", source: "claude_proxy", plan: "pro", quotas: [] },
  ] });
  assert.deepEqual(subscriptions.map(s => s.name), ["Claude", "Claude US"]);
  assert.deepEqual(subscriptions[1].windows, []);
  const { panel } = fixture();
  assert.match(text(panel.row(subscriptions[1], {}, false)), /Claude US/);
  panel.monitor.subscriptions = subscriptions;
  panel.expanded = panel.revealed = "claude-us";
  assert.equal(text(byID(panel.render(), "quota-account-claude-us")), "Anthropic · Pro");
  subscriptions[1].accountEmail = "test@example.test";
  assert.equal(text(byID(panel.render(), "quota-account-claude-us")), "test@example.test · Anthropic · Pro");
});

const rawUsage = {
  calls: 807, cost_usd: 48.15, unpriced: 0, partial: false,
  input_tokens: 1200, output_tokens: 200, reasoning_tokens: 50, cache_read_tokens: 3000, cache_write_tokens: 100,
  since: null, generated_at: "2026-11-18T12:00:00Z",
};
function usageWindow(raw) {
  return data.normalizeSnapshot({ schema_version: 1, generated_at: rawUsage.generated_at,
    subscriptions: [{ id: "test", provider: "codex", quotas: [{ id: "week", usage: raw }] }] }).subscriptions[0].windows[0];
}
test("local usage normalizes valid, missing and invalid values without inventing zeros", () => {
  assert.deepEqual(usageWindow(rawUsage).usage, {
    calls: 807, costUSD: 48.15, unpriced: 0, partial: false,
    tokens: { input: 1200, output: 200, reasoning: 50, cacheRead: 3000, cacheWrite: 100 },
    since: null, generatedAt: rawUsage.generated_at,
  });
  for (const raw of [null, undefined, false, "bad", []]) assert.equal(usageWindow(raw).usage, null);
  const broken = usageWindow({ calls: "807", cost_usd: -1, input_tokens: NaN, generated_at: "bad" }).usage;
  assert.equal(broken.calls, null);
  assert.equal(broken.costUSD, null);
  assert.equal(broken.tokens.input, null);
  assert.equal(broken.tokens.output, null);
  assert.equal(broken.generatedAt, null);
  assert.equal(usageWindow({ ...rawUsage, calls: 0, cost_usd: 0 }).usage.calls, 0);
});
test("API-price detail row covers ordinary, unpriced, partial and stale estimates", () => {
  const { apiUsageRow } = fixture().detailHelpers;
  const usage = usageWindow(rawUsage).usage;
  const now = "2026-11-18T12:15:00Z", ordinary = apiUsageRow(usage, now);
  assert.equal(ordinary.value, "$48.15 · 807 выз.");
  assert.equal(ordinary.stale, false);
  assert.match(ordinary.tooltip, /вход 1.2k · выход 200/);
  assert.match(ordinary.tooltip, /Кэш: чтение 3.0k · запись 100/);
  assert.match(ordinary.tooltip, /оценка по ценам API, не счёт/);
  const unknown = apiUsageRow({ ...usage, unpriced: 2 }, now);
  assert.equal(unknown.value, "$48.15 + ? · 807 выз.");
  assert.match(unknown.tooltip, /2 вызовов без цены в models.dev/);
  assert.match(apiUsageRow({ ...usage, partial: true }, now).tooltip, /учёт начат позже начала окна/);
  const stale = apiUsageRow(usage, "2026-11-18T12:15:01Z");
  assert.equal(stale.stale, true);
  assert.match(stale.tooltip, /данные учёта устарели/);
  assert.equal(apiUsageRow({ ...usage, costUSD: null, calls: null }, now).value, "— · — выз.");
});
test("the detail card explains the forecast within its height budget", () => {
  const s = { ...account(present(quota("week", 604800, 80, 0.5))), observedAt: iso(Date.now()) };
  const { panel, cx, timers, detailHelpers } = fixture(268, undefined, palette);
  panel.monitor.subscriptions = [s];
  panel.setOpen(s.id, true, cx); timers[0].callback(cx);
  const section = byID(panel.render(), "quota-window-a-week");
  assert.equal(text(byID(section, "quota-verdict-a-week")), "Не хватит");
  assert.match(text(section), /Кончится.*до сброса.*Темп/);
  assert.equal(section.attrs.h[0], 136 + 2 * 20);
  assert.equal(detailHelpers.detailsHeight(s), 64 + 77 + 2 + 136 + 40);
});
test("API-price row adds exactly 20px to bar details, uses dim for stale, never appears in counters", () => {
  const { panel, detailHelpers, cx, timers } = fixture(268, undefined, { dim: "dim", foreground: "ink" });
  const base = { ...subscriptions[0], windows: [{ ...subscriptions[0].windows[0], resetsAt: "2099-01-01T00:00:00Z" }] };
  const withUsage = { ...base, windows: [{ ...base.windows[0],
    usage: usageWindow({ ...rawUsage, generated_at: "2000-01-01T00:00:00Z" }).usage }] };
  const now = "2026-11-18T12:00:00Z";
  assert.equal(detailHelpers.detailsHeight(withUsage, {}, undefined, now) - detailHelpers.detailsHeight(base, {}, undefined, now), 20);
  panel.monitor.subscriptions = [withUsage];
  panel.setOpen(base.id, true, cx); timers[0].callback(cx);
  const root = panel.render(), value = nodes(root).find(el => text(el) === "$48.15 · 807 выз.");
  assert.ok(text(root).includes("По ценам API"));
  assert.equal(value.attrs.text_color[0], "dim");
  assert.match(value.attrs.tooltip[0], /данные учёта устарели/);
  const counter = { ...base, windows: [{ ...base.windows[0], metric: "counter" }] };
  const counterUsage = { ...counter, windows: [{ ...counter.windows[0], usage: usageWindow(rawUsage).usage }] };
  assert.equal(detailHelpers.detailsHeight(counterUsage, {}, undefined, now), detailHelpers.detailsHeight(counter, {}, undefined, now));
  panel.monitor.subscriptions = [counterUsage];
  assert.equal(text(panel.render()).includes("По ценам API"), false);
});
const consoleFixture = await import("./fixtures/quota-console.js");

test("five subscriptions retain Go last, five-hour primary and API usage in a scrollable list", () => {
  const go = { id: "opencode-go", provider: "opencode", status: "ok", quotas: [
    { id: "go_weekly", used_percent: 43, window: { period: "week" } },
    { id: "go_monthly", used_percent: 21, window: { period: "month" } },
    { id: "go_rolling", used_percent: 7, window: { duration_seconds: 18000 }, usage: rawUsage },
  ] };
  const normalized = data.normalizeSnapshot({ schema_version: 1, generated_at: rawUsage.generated_at,
    subscriptions: [go, ...["kimi", "ollama", "claude", "codex"].map(provider => ({ id: provider, provider, quotas: [] }))] });
  assert.deepEqual(normalized.subscriptions.map(s => s.provider), ["openai", "anthropic", "ollama", "kimi", "opencode"]);
  const subscription = normalized.subscriptions.at(-1);
  assert.equal(subscription.name, "OpenCode Go");
  assert.equal(subscription.primaryWindowId, "go_rolling");
  assert.equal(metrics.usage(metrics.primaryWindow(subscription)), 7);
  assert.equal(subscription.windows.at(-1).usage.costUSD, 48.15);
  for (const width of [268, 44]) {
    const { panel } = fixture(width);
    panel.monitor.subscriptions = normalized.subscriptions;
    const root = panel.render();
    const list = nodes(root).find(el => el.attrs.overflow_y_scrollbar);
    assert.ok(list, "scrolling remains available when the viewport cannot fit every row");
    assert.equal(list.childNodes.length, 5);
    assert.equal(text(byID(root, "quota-opencode-go-usage")), "7%");
    if (width === 268) {
      const layout = JSON.parse(fs.readFileSync(new URL("../layouts/trin.json", import.meta.url), "utf8"));
      const find = node => node.id === "quotas" ? node : (node.children ?? []).map(find).find(Boolean);
      const rowsHeight = normalized.subscriptions.reduce((sum, s) => sum + byID(root, `quota-${s.id}`).attrs.h[0], 0);
      assert.ok(find(layout).size.px >= 28 + rowsHeight + 8 + 1, "wide block fits header, all five rows, padding and border");
    }
  }
});

test("the console snapshot keeps counters and a percentage-free refusal", () => {
  const normalized = data.normalizeSnapshot(consoleFixture.consolePayload);
  assert.equal(normalized.subscriptions.length, 1);
  const s = normalized.subscriptions[0];
  assert.equal(s.provider, "opencode");
  assert.equal(s.name, "OpenCode Go");
  assert.equal(s.primaryWindowId, "go_weekly");
  const free = s.windows.find(w => w.id === "provider_refusal");
  assert.equal(free.metric, "counter");
  assert.equal(free.name, "Отказ провайдера");
  assert.equal(free.usedPercent, null);
  const model = s.windows.find(w => w.id === "model_minimax_m3_1_flash_free");
  assert.equal(model.metric, "counter");
  assert.equal(model.used, 121);
  assert.equal(model.scope, "free");
  assert.equal(model.counters.input_tokens, 314460);
  assert.equal(metrics.usage(model), null, "a counter has no percentage");
  const weekly = s.windows.find(w => w.id === "go_weekly");
  assert.equal(weekly.limited, true);
  assert.equal(s.balances[0].label, "Баланс кредитов");
  assert.equal(s.balances[0].value, 12.5);
});

test("an unknown provider keeps its own name and order", () => {
  const normalized = data.normalizeSnapshot({ schema_version: 1, generated_at: consoleFixture.CONSOLE_NOW,
    subscriptions: [{ id: "x", provider: "mystery", status: "ok", quotas: [] }] });
  const [subscription] = normalized.subscriptions;
  assert.equal(subscription.name, "mystery");
  const mark = fixture().panel.mark(subscription, {});
  assert.equal(text(mark), "M");
  assert.equal(nodes(mark).some(el => el.attrs.asset), false);
});

test("the Google subscription uses the Agents logo in wide and narrow rows and in details", () => {
  const [subscription] = data.normalizeSnapshot({ schema_version: 1, generated_at: DEMO_NOW, subscriptions: [
    { id: "google-test", provider: "google", status: "ok", quotas: [{ id: "gemini_5h", used_percent: 37 }] },
  ] }).subscriptions;
  for (const [width, rowIconSize] of [[268, 16], [44, 22]]) {
    const muted = "#929292";
    const { panel, cx, timers } = fixture(width, 900, { muted });
    panel.monitor.subscriptions = [subscription];
    panel.setOpen(subscription.id, true, cx); timers[0].callback(cx);
    const root = panel.render(), id = subscription.id;
    const row = byID(root, `quota-${id}`), card = byID(root, `quota-details-${id}`);
    for (const [section, size] of [[row, rowIconSize], [card, 22]]) {
      const icon = nodes(section).find(el => el.attrs.asset?.[0] === "mods/trin-agents/model-google.svg");
      assert.equal(icon?.attrs.size[0], size);
      assert.equal(icon.attrs.text_color[0], muted);
      assert.equal(nodes(section).some(el => el.childNodes.includes("G")), false);
    }
    assert.equal(text(byID(row, `quota-${id}-usage`)), "37%");
  }
});

test("the console row shows Go allowance while refusal details never invent a percentage", () => {
  const { panel, cx, timers } = fixture();
  const s = consoleFixture.consoleSubscription;
  panel.monitor.subscriptions = [s];
  const row = byID(panel.render(), `quota-${s.id}`);
  assert.equal(text(byID(row, `quota-${s.id}-usage`)), "12%");
  panel.setOpen(s.id, true, cx); timers[0].callback(cx);
  const detail = panel.render();
  const free = byID(detail, `quota-window-${s.id}-provider_refusal`);
  assert.ok(text(free).includes("Отказ провайдера"));
  assert.ok(text(free).includes("HTTP 429"));
  assert.ok(text(free).includes("Повтор"));
  assert.equal(text(free).includes("%"), false);
  assert.equal(byID(free, `quota-track-${s.id}-provider_refusal`), undefined);
  const model = byID(detail, `quota-window-${s.id}-model_minimax_m3_1_flash_free`);
  assert.ok(text(model).includes("121 запрос"), text(model));
  assert.ok(text(model).includes("314k"), text(model));
  assert.ok(text(model).includes("бесплатно"), text(model));
  assert.equal(model.attrs.h[0], 46 + 5 * 16 + 4 * 4 + 1,
    "counter height includes all four gaps between five rows");
  assert.equal(text(model).includes("%"), false, "a counter never shows a percentage");
  const weekly = byID(detail, `quota-window-${s.id}-go_weekly`);
  assert.equal(text(weekly).includes("Без лимита"), false);
  assert.ok(text(weekly).includes("12%"));
});

test("a pay-as-you-go row without any percentage shows the balance, not a dash", () => {
  const { panel } = fixture();
  const s = { ...consoleFixture.consoleSubscription,
    windows: consoleFixture.consoleSubscription.windows.filter(w => w.metric === "counter") };
  panel.monitor.subscriptions = [s];
  const row = byID(panel.render(), `quota-${s.id}`);
  assert.equal(text(byID(row, `quota-${s.id}-usage`)), "$12.50");
});

test("a provider window name keeps its scope visible", () => {
  const { panel, cx, timers } = fixture();
  const s = { ...consoleFixture.consoleSubscription, id: "claude-scoped", provider: "anthropic", name: "Claude",
    primaryWindowId: "seven_day_fable",
    windows: [{ id: "seven_day_fable", metric: "quota", unit: "percent", name: "Неделя", label: "Неделя",
      usedPercent: 10, remainingPercent: 90, used: null, limit: null, remaining: null, counters: {},
      limited: null, observedAt: null, startedAt: null, resetsAt: null, durationSeconds: 604800,
      period: "week", scope: "Fable" }] };
  panel.monitor.subscriptions = [s];
  panel.setOpen(s.id, true, cx); timers[0].callback(cx);
  const detail = panel.render();
  const window = byID(detail, `quota-window-${s.id}-seven_day_fable`);
  assert.ok(text(window).includes("Неделя · Fable"), text(window));
});

test("OpenCode uses its official 4:5 logo, not the Zen Z", () => {
  const logo = read("provider-opencode.svg");
  assert.match(logo, /viewBox="0 0 240 300"/);
  assert.match(logo, /M180 60H60V240H180V60ZM240 300H0V0H240V300Z/);
  const { panel } = fixture();
  for (const [size, expectedWidth, expectedHeight] of [[16, 12, 15], [22, 16, 20]]) {
    const mark = panel.mark(consoleFixture.consoleSubscription, {}, size);
    assert.equal(mark.childNodes[0].attrs.w[0], expectedWidth);
    assert.equal(mark.childNodes[0].attrs.h[0], expectedHeight);
  }
});

test("counter labels and values cannot wrap into adjacent rows", () => {
  const { panel, cx, timers } = fixture();
  const s = consoleFixture.consoleSubscription;
  panel.monitor.subscriptions = [s];
  panel.setOpen(s.id, true, cx); timers[0].callback(cx);
  const model = byID(panel.render(), `quota-window-${s.id}-model_minimax_m3_1_flash_free`);
  const label = nodes(model).find(el => el.childNodes.includes("Входные токены"));
  assert.equal(label.attrs.w[0], 112);
  assert.ok(label.attrs.truncate);
  assert.equal(label.attrs.tooltip[0], "Входные токены");
  const value = nodes(model).find(el => el.childNodes.includes("314k"));
  assert.ok(value.attrs.truncate);
  assert.ok(value.attrs.min_w);
});
