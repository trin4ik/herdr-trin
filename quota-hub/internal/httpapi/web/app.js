import { assess, fullWindowCost, worstTone, HOUR, DAY } from "./forecast.js";
import { ICONS } from "./icons.js";

const REFRESH = 60e3;
const PROVIDERS = {
  codex: ["openai", "Codex"], openai: ["openai", "Codex"],
  claude: ["anthropic", "Claude"], anthropic: ["anthropic", "Claude"],
  google: ["google", "Google"], opencode: ["opencode", "OpenCode Go"],
  kimi: ["kimi", "Kimi"], ollama: ["ollama", "Ollama"],
};
const PLANS = { prolite: "Pro Lite", pro_lite: "Pro Lite", "pro-lite": "Pro Lite", plus: "Plus", pro: "Pro", max: "Max",
  ultra: "Ultra", free: "Free", team: "Team", enterprise: "Enterprise", go: "Go" };
const ERRORS = {
  timeout: "провайдер не ответил вовремя", network_error: "нет связи с провайдером",
  rate_limited: "провайдер ограничил частоту запросов", auth_required: "нужно войти заново",
  access_denied: "провайдер отказал в доступе", credentials_unavailable: "не найден вход на сервере",
  source_identity_changed: "на сервере сменился аккаунт",
};
const METRICS = { credits_balance: "Баланс кредитов", purchased_balance: "Купленный баланс", credit_limit: "Лимит кредитов" };
const VERDICTS = {
  counter: "Счётчик", unlimited: "Без лимита", unknown: "Нет данных", expired: "Ждём данные", spent: "Исчерпан",
  nearly: "Почти исчерпан", short: "Не хватит", risk: "Может не хватить", tight: "Впритык",
  early: "Только началось", untouched: "Свободно", enough: "Хватит", unmeasured: "Темп неизвестен",
};

/* ---------- text ---------- */

const decimal = (value, digits) => value.toLocaleString("ru-RU", { maximumFractionDigits: digits });
const percent = value => value > 0 && value < 1 ? "<1%" : `${Math.round(value)}%`;
const rateText = (perMs, unit) => {
  const value = perMs * unit;
  return `${decimal(value, value < 10 ? 1 : 0)}% ${unit === HOUR ? "в час" : "в день"}`;
};
const rateUnit = a => a.duration != null && a.duration <= DAY ? HOUR : DAY;

function span(ms) {
  const minutes = Math.max(0, Math.round(ms / 60e3));
  if (minutes < 1) return "меньше минуты";
  const days = Math.floor(minutes / 1440), hours = Math.floor(minutes % 1440 / 60), rest = minutes % 60;
  if (days) return hours ? `${days} д ${hours} ч` : `${days} д`;
  if (hours) return rest ? `${hours} ч ${rest} мин` : `${hours} ч`;
  return `${rest} мин`;
}

const clock = new Intl.DateTimeFormat("ru-RU", { hour: "2-digit", minute: "2-digit" });
const weekday = new Intl.DateTimeFormat("ru-RU", { weekday: "short" });
const dayMonth = new Intl.DateTimeFormat("ru-RU", { day: "numeric", month: "short" });
function when(at, now) {
  const hhmm = clock.format(at);
  if (new Date(at).toDateString() === new Date(now).toDateString()) return hhmm;
  if (Math.abs(at - now) < 6 * DAY) return `${weekday.format(at)} ${hhmm}`;
  return `${dayMonth.format(at)} ${hhmm}`;
}
const ago = (at, now) => now - at < 45e3 ? "только что" : `${span(now - at)} назад`;

function tokens(value) {
  if (value < 1e3) return String(value);
  if (value < 1e6) return `${decimal(value / 1e3, 0)} тыс.`;
  if (value < 1e9) return `${decimal(value / 1e6, value < 1e7 ? 1 : 0)} млн`;
  return `${decimal(value / 1e9, 1)} млрд`;
}
const money = value => `$${value.toLocaleString("ru-RU", { minimumFractionDigits: value < 100 ? 2 : 0, maximumFractionDigits: value < 100 ? 2 : 0 })}`;
function plural(value, one, few, many) {
  const tens = value % 100, units = value % 10;
  if (tens > 10 && tens < 20) return many;
  return units === 1 ? one : units > 1 && units < 5 ? few : many;
}
const count = (value, ...forms) => `${decimal(value, 0)} ${plural(value, ...forms)}`;

const SCOPES = { free: "Бесплатно", code: "Код", total: "Всего" };
const scopeName = scope => scope ? SCOPES[scope.toLowerCase()] ?? scope : null;

// Columns of the overview: windows of the same length share one.
function windowKind(quota) {
  const { period, duration_seconds: seconds } = quota.window ?? {};
  if (period === "month") return { key: "month", order: 4e6, name: "Месяц" };
  if (period === "week" || seconds === 604800) return { key: "week", order: 604800, name: "Неделя" };
  if (period === "day" || seconds === 86400) return { key: "day", order: 86400, name: "Сутки" };
  if (seconds > 0) {
    const name = seconds % 3600 ? `${Math.round(seconds / 60)} мин` : count(seconds / 3600, "час", "часа", "часов");
    return { key: `s${seconds}`, order: seconds, name };
  }
  return { key: "other", order: 5e6, name: "Другие лимиты" };
}

function explain(a, now) {
  const until = a.reset != null ? when(a.reset, now) : null;
  const recent = a.recentSpan ? `последних ${a.recentSpan <= DAY && a.recentSpan >= DAY - HOUR ? "суток" : span(a.recentSpan)}` : "";
  const dry = a.runsOut != null ? when(a.runsOut, now) : null;
  const early = a.runsOut != null ? span(a.reset - a.runsOut) : null;
  const unit = rateUnit(a);
  switch (a.state) {
    case "unlimited": return "Провайдер сообщает, что ограничение сейчас не действует.";
    case "unknown": return "Провайдер не сообщил, сколько израсходовано.";
    case "expired": return `Окно сбросилось ${until}, но новых данных после этого ещё не было.`;
    case "spent": return until ? `Лимит закрыт до ${until}, ещё ${span(a.reset - now)}.` : "Лимит закрыт, время сброса неизвестно.";
    case "nearly": return `Осталось ${percent(100 - a.used)}${until ? `, а сброс только ${until}, через ${span(a.reset - now)}` : ""}.`;
    case "untouched": return until ? `Расхода ещё не было. Сброс ${until}.` : "Расхода нет. Окно начнёт отсчёт с первого запроса.";
    case "unmeasured": return "Нет времени начала или сброса, прогноз посчитать не по чему.";
    case "early": return `Прошло всего ${span(a.at - a.start)}, темп ещё не показателен.`;
    case "short":
      if (a.runsOut <= now) return `По темпу лимит должен был кончиться ${dry}, проверить нечем: данные старые.`;
      return `Лимит кончится примерно ${dry}, за ${early} до сброса. Чтобы дотянуть, нужно не больше ${rateText(a.safeRate, unit)}.`;
    case "risk":
      if (a.runsOut <= now) return `При худшем темпе лимит мог кончиться ${dry}, проверить нечем: данные старые.`;
      return a.recentIsWorse
        ? `Если жечь темпом ${recent}, лимит кончится ${dry}, за ${early} до сброса. Средним темпом хватит.`
        : `Средним темпом лимит кончился бы ${dry}, за ${early} до сброса. За последнее время расход ниже, так что может хватить.`;
    case "tight": return `К сбросу ${until} уйдёт ${forecastText(a)}. Запаса почти нет.`;
    default: return `К сбросу ${until} уйдёт ${forecastText(a)}. Запас есть.`;
  }
}

function forecastText(a) {
  const low = Math.round(a.low), high = Math.round(a.high);
  return high - low < 3 ? `около ${high}%` : `${low}–${high}%`;
}
function forecastShort(a) {
  if (a.high == null) return null;
  if (a.high >= 100) return a.low >= 100 ? "прогноз больше 100%" : `прогноз ${Math.round(a.low)}–100%+`;
  return `прогноз ${forecastText(a).replace("около ", "≈ ")}`;
}

/* ---------- DOM ---------- */

const SVG = "http://www.w3.org/2000/svg";
function fill(node, props, children) {
  for (const [key, value] of Object.entries(props ?? {})) {
    if (value == null || value === false) continue;
    if (key === "style") for (const [name, v] of Object.entries(value)) node.style.setProperty(name, v);
    else if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
    else node.setAttribute(key, value === true ? "" : value);
  }
  node.append(...children.flat(3).filter(child => child != null && child !== false));
  return node;
}
const h = (tag, props, ...children) => fill(document.createElement(tag), props, children);
const s = (tag, props, ...children) => fill(document.createElementNS(SVG, tag), props, children);

function icon(provider) {
  const mark = ICONS[PROVIDERS[provider]?.[0]];
  if (!mark) return h("span", { class: "icon", "aria-hidden": "true" });
  return s("svg", { class: "icon", viewBox: mark.viewBox, "aria-hidden": "true", "fill-rule": "evenodd" }, mark.paths.map(d => s("path", { d })));
}

function bar(a) {
  const width = value => ({ width: `${Math.min(100, Math.max(0, value))}%` });
  const known = a.used != null && !["expired", "unlimited"].includes(a.state);
  return h("span", { class: "bar", "aria-hidden": "true" },
    h("i", { class: "track" }),
    known && a.high != null && h("i", { class: "ahead", style: width(a.high) }),
    known && a.used > 0 && h("i", { class: "used", style: width(a.used) }),
    known && a.elapsed != null && h("i", { class: "clock", style: { left: `${a.elapsed * 100}%` } }));
}

/* ---------- burn chart ---------- */

function ticks(a, width) {
  const list = [], room = Math.max(2, Math.floor(width / 62));
  const add = (at, text) => list.push({ at, text });
  const date = new Date(a.start);
  if (a.duration <= DAY) {
    const total = a.duration / HOUR, step = Math.max(1, Math.ceil(total / room));
    date.setMinutes(0, 0, 0);
    for (date.setHours(date.getHours() + 1); date.getTime() < a.reset; date.setHours(date.getHours() + step)) add(date.getTime(), clock.format(date));
  } else {
    const total = a.duration / DAY, step = Math.max(1, Math.ceil(total / room));
    date.setHours(0, 0, 0, 0);
    for (date.setDate(date.getDate() + 1); date.getTime() < a.reset; date.setDate(date.getDate() + step)) {
      add(date.getTime(), total <= 8 ? weekday.format(date) : dayMonth.format(date));
    }
  }
  return list;
}

const charts = new WeakMap();
const resize = new ResizeObserver(entries => {
  for (const { target, contentRect } of entries) if (contentRect.width > 0) charts.get(target)?.(contentRect.width);
});

function chart(a, now, title) {
  const node = h("div", { class: "chart", role: "img", "aria-label": `График расхода, ${title}: ${explain(a, now)}` });
  const tip = h("div", { class: "tip", hidden: true });
  const points = a.points.length ? a.points : [{ at: a.at, used: a.used }];
  const last = points.at(-1);
  // The last recorded point may be older than the confirmed value.
  const line = a.at > last.at ? [...points, { at: a.at, used: a.used }] : points;

  charts.set(node, width => {
    const left = 34, right = 2, top = 8, bottom = 22, height = 176;
    const x = at => left + (at - a.start) / a.duration * (width - left - right);
    const y = used => top + (1 - used / 100) * (height - top - bottom);
    const floor = y(0), end = { at: a.at, used: a.used };
    const reach = value => value <= 100 ? [a.reset, value] : [a.at + (100 - a.used) / (value - a.used) * (a.reset - a.at), 100];
    const path = line.map((p, i) => `${i ? "L" : "M"}${x(p.at).toFixed(1)} ${y(p.used).toFixed(1)}`).join("");
    const forecast = a.high != null && a.reset > a.at;
    const [highAt, high] = forecast ? reach(a.high) : [], [lowAt, low] = forecast ? reach(a.low) : [];
    const dryWidth = a.runsOut != null ? x(a.reset) - x(Math.max(a.runsOut, a.start)) : 0;
    const dryText = a.runsOut != null ? `без лимита ${span(a.reset - a.runsOut)}` : "";
    const probe = s("line", { class: "probe", y1: top, y2: floor, visibility: "hidden" });

    const svg = s("svg", { viewBox: `0 0 ${width} ${height}`, "aria-hidden": "true" },
      a.runsOut != null && s("rect", { class: "dry", x: x(a.runsOut), y: top, width: Math.max(0, dryWidth), height: floor - top }),
      [0, 50, 100].map(v => [
        s("line", { class: v === 100 ? "limit" : "grid", x1: left, x2: width - right, y1: y(v), y2: y(v) }),
        s("text", { x: left - 6, y: y(v) + 4, "text-anchor": "end" }, v ? `${v}%` : "0"),
      ]),
      ticks(a, width - left).map(t => {
        const at = x(t.at);
        return [s("line", { class: "grid", x1: at, x2: at, y1: floor, y2: floor + 4 }),
          at > left + 14 && at < width - 18 && s("text", { x: at, y: height - 4, "text-anchor": "middle" }, t.text)];
      }),
      s("line", { class: "even", x1: x(a.start), y1: floor, x2: x(a.reset), y2: y(100) }),
      forecast && s("path", { class: "cone", d: `M${x(end.at)} ${y(end.used)}L${x(highAt)} ${y(high)}${a.high > 100 ? `L${x(a.low > 100 ? lowAt : a.reset)} ${y(100)}` : ""}L${x(lowAt)} ${y(low)}Z` }),
      forecast && s("path", { class: "ahead", d: `M${x(end.at)} ${y(end.used)}L${x(highAt)} ${y(high)}` }),
      forecast && a.high - a.low >= 3 && s("path", { class: "ahead", d: `M${x(end.at)} ${y(end.used)}L${x(lowAt)} ${y(low)}` }),
      s("path", { class: "area", d: `${path}L${x(line.at(-1).at)} ${floor}L${x(line[0].at)} ${floor}Z` }),
      s("path", { class: "burn", d: path }),
      s("line", { class: "now", x1: x(now), x2: x(now), y1: top, y2: floor }),
      dryWidth > dryText.length * 6.4 + 12 && s("text", { class: "dry-text", x: x(a.reset) - 8, y: floor - 8, "text-anchor": "end" }, dryText),
      s("circle", { class: "dot", cx: x(end.at), cy: y(end.used), r: 4.5 }),
      probe);

    const show = event => {
      const box = node.getBoundingClientRect();
      const px = Math.min(width - right, Math.max(left, event.clientX - box.left));
      const at = a.start + (px - left) / (width - left - right) * a.duration;
      let text = "нет данных";
      if (at > a.at) {
        if (forecast) {
          const share = (at - a.at) / (a.reset - a.at);
          const from = Math.round(Math.min(100, a.used + (a.low - a.used) * share)), to = Math.round(Math.min(100, a.used + (a.high - a.used) * share));
          text = `прогноз ${from === to ? to : `${from}–${to}`}%`;
        }
      } else if (at >= line[0].at) {
        text = `сожжено ${percent(line.findLast(p => p.at <= at).used)}`;
      }
      tip.textContent = `${when(at, now)}: ${text}`;
      tip.hidden = false;
      const x0 = px + 10 + tip.offsetWidth > width ? px - 10 - tip.offsetWidth : px + 10;
      tip.style.setProperty("transform", `translate(${Math.max(0, x0)}px, 12px)`);
      for (const key of ["x1", "x2"]) probe.setAttribute(key, px);
      probe.setAttribute("visibility", "visible");
    };
    node.onpointermove = node.onpointerdown = show;
    node.onpointerleave = () => { tip.hidden = true; probe.setAttribute("visibility", "hidden"); };
    tip.hidden = true;
    node.replaceChildren(svg, tip);
  });
  resize.observe(node);
  return node;
}

/* ---------- window panel ---------- */

function facts(a, now) {
  const unit = rateUnit(a), rate = a.recentRate ?? a.averageRate;
  const item = (name, value, note) => h("div", null, h("dt", null, name), h("dd", null, value, note && h("small", null, note)));
  return h("dl", { class: "facts" },
    item("Сожжено", percent(a.used), a.elapsed != null && `времени прошло ${percent(a.elapsed * 100)}`),
    rate != null && item("Темп сейчас", rateText(rate, unit), a.recentRate != null && a.averageRate != null && `в среднем ${rateText(a.averageRate, unit)}`),
    a.safeRate != null && a.state !== "spent" && item("Можно тратить", rateText(a.safeRate, unit), "чтобы дожить до сброса"),
    a.reset != null && item("Сброс", when(a.reset, now), `через ${span(a.reset - now)}`));
}

function past(a) {
  const list = a.previous;
  if (!list.length) return null;
  const peaks = list.map(w => w.peak_percent).sort((x, y) => x - y);
  const median = peaks[Math.floor(peaks.length / 2)], hit = peaks.filter(p => p >= 95).length;
  return h("div", { class: "past" },
    h("div", { class: "split" }, h("span", null, "Прошлые окна с расходом"),
      h("span", null, `${list.length > 2 ? `обычно ${percent(median)}, ` : ""}${hit ? `до 95% и выше дошли ${hit} из ${list.length}` : "до 95% ни одно не дошло"}`)),
    h("ul", { class: "history" }, list.map(w => {
      const label = `${dayMonth.format(Date.parse(w.first_seen_at))} – ${dayMonth.format(Date.parse(w.last_seen_at))}, ${clock.format(Date.parse(w.last_seen_at))}: ${percent(w.peak_percent)}`;
      return h("li", { title: label, "aria-label": label, "data-tone": w.peak_percent >= 95 ? "bad" : null, style: { height: `${Math.max(3, w.peak_percent)}%` } });
    })));
}

function models(quota, history, a) {
  const usage = quota.usage;
  if (!usage || a.state === "expired") return null;
  if (!usage.calls) {
    // Zero known calls next to real use means the ledger is blind, not that work was free.
    return a.used >= 1 ? h("div", { class: "models" }, h("p", { class: "hint" }, "Кто тратил, неизвестно: в локальном учёте нет вызовов этой подписки.")) : null;
  }
  const list = history?.models ?? [];
  const total = list.reduce((sum, m) => sum + m.cost_usd, 0);
  const share = m => total > 0 ? m.cost_usd / total : m.calls / usage.calls;
  const shown = [...list].sort((x, y) => share(y) - share(x) || y.calls - x.calls).slice(0, 5);
  const rest = list.length - shown.length;
  const all = usage.input_tokens + usage.output_tokens + usage.cache_read_tokens + usage.cache_write_tokens;
  return h("div", { class: "models" },
    h("div", { class: "split" }, h("span", null, "Кто сжёг"),
      h("span", null, `${total > 0 || usage.cost_usd > 0 ? `${money(usage.cost_usd)} по ценам API, ` : ""}${count(usage.calls, "вызов", "вызова", "вызовов")}, ${tokens(all)} токенов`)),
    shown.length > 0 && h("ul", null, shown.map(m => h("li", null,
      h("span", { title: `${m.provider ?? "?"} / ${m.model ?? "?"}` }, m.model ?? "неизвестная модель"),
      h("div", { class: "share" }, h("i", { style: { width: `${share(m) * 100}%` } })),
      h("span", null, m.unpriced === m.calls ? "нет цены" : m.cost_usd ? money(m.cost_usd) : "$0"),
      h("span", null, count(m.calls, "вызов", "вызова", "вызовов"))))),
    rest > 0 && h("p", { class: "hint" }, `И ещё ${count(rest, "модель", "модели", "моделей")}.`),
    usage.partial && h("p", { class: "hint" }, "Учёт начался позже, чем окно: реальный расход больше."));
}

function counters(quota) {
  const rows = [["Использовано", quota.used], ["Лимит", quota.limit], ["Осталось", quota.remaining]].filter(([, v]) => v != null);
  return h("dl", { class: "facts" }, rows.map(([name, value]) => h("div", null, h("dt", null, name), h("dd", null, `${decimal(value, 2)} ${quota.unit === "percent" ? "%" : quota.unit}`))));
}

function panel(item, now) {
  const { quota, a, history, title } = item;
  const drawn = a.duration > 0 && a.used > 0 && a.state !== "expired";
  return h("section", { class: drawn ? "window" : "window empty", "data-tone": a.tone },
    h("header", null, h("h4", null, title), h("span", { class: "verdict" }, VERDICTS[a.state])),
    a.state === "counter" ? counters(quota) : h("p", { class: "why" }, explain(a, now)),
    h("div", { class: "split-body" },
      drawn && h("div", null, chart(a, now, title), facts(a, now)),
      h("div", null, past(a), models(quota, history, a))));
}

/* ---------- page ---------- */

function prepare(snapshot, insights, now) {
  const extra = new Map((insights?.subscriptions ?? []).map(sub => [sub.id, new Map(sub.quotas.map(q => [q.id, q]))]));
  return snapshot.subscriptions.map(sub => {
    const items = (sub.quotas ?? []).map(quota => {
      const history = extra.get(sub.id)?.get(quota.id), kind = windowKind(quota);
      return { quota, history, kind, scope: scopeName(quota.scope), title: quota.label?.trim() || kind.name, a: assess(quota, sub, history, now) };
    });
    const pools = new Map();
    for (const item of items) pools.set(item.scope, [...pools.get(item.scope) ?? [], item]);
    const name = sub.display_name?.trim() || PROVIDERS[sub.provider]?.[1] || sub.provider;
    const plan = sub.plan && (PLANS[sub.plan.toLowerCase()] ?? sub.plan);
    return { sub, name, plan, pools: [...pools], stale: sub.stale || sub.status !== "ok" };
  });
}

function answer(accounts) {
  const groups = { ok: [], warn: [], bad: [], idle: [] };
  for (const { name, pools, stale } of accounts) {
    if (!pools.length) groups.idle.push(name);
    for (const [scope, items] of pools) {
      const tone = worstTone(items.map(item => item.a));
      const label = scope && pools.length > 1 ? `${name} ${scope}` : name;
      groups[tone !== "bad" && stale ? "idle" : tone].push(label);
    }
  }
  const titles = { ok: "Можно работать", warn: "Следить за темпом", bad: "Лимит на исходе", idle: "Нет свежих данных" };
  return h("dl", { class: "answer" }, Object.entries(groups).filter(([, names]) => names.length)
    .map(([tone, names]) => h("div", { "data-tone": tone }, h("dt", null, titles[tone]), h("dd", null, names.join(", ")))));
}

function overview(accounts, now) {
  const kinds = new Map();
  for (const { pools } of accounts) for (const [, items] of pools) for (const { kind } of items) kinds.set(kind.key, kind);
  const columns = [...kinds.values()].sort((x, y) => x.order - y.order);
  const cell = (item, id) => {
    const { a, title } = item;
    const note = a.state === "counter" ? null : a.state === "expired" ? `было ${percent(a.used)}` : forecastShort(a);
    return h("a", { class: "cell", href: `#${id}`, "data-tone": a.tone },
      h("span", { class: "cell-head" },
        h("b", null, a.state === "expired" || a.used == null ? "—" : percent(a.used), h("span", { class: "label" }, title)),
        h("span", { class: "verdict" }, VERDICTS[a.state])),
      bar(a),
      h("span", { class: "cell-foot" }, h("span", null, note ?? ""),
        h("span", null, a.reset == null ? "" : a.reset <= now ? "сброс прошёл" : `сброс через ${span(a.reset - now)}`)));
  };
  return h("table", { class: "overview" },
    h("thead", null, h("tr", null, h("th", { scope: "col" }, "Аккаунт"), columns.map(c => h("th", { scope: "col" }, c.name)))),
    h("tbody", null, accounts.flatMap(({ sub, name, plan, pools, stale }) => {
      const id = `account-${sub.id}`, rows = pools.length ? pools : [[null, []]];
      const who = h("a", { class: "who", href: `#${id}` }, icon(sub.provider), h("span", { class: "name" }, name, plan && ` ${plan}`),
        sub.account_email && h("small", { title: sub.account_email }, sub.account_email),
        stale && h("small", { class: "alert" }, sub.last_success_at ? `данные ${ago(Date.parse(sub.last_success_at), now)}` : "данных ещё не было"));
      return rows.map(([scope, items], index) => h("tr", { class: index ? "pool" : null },
        h("td", null, index === 0 && who, scope && h("span", { class: "poolname" }, scope)),
        columns.map(column => h("td", null, items.filter(item => item.kind.key === column.key).map(item => cell(item, id))))));
    })));
}

function legend() {
  const sample = (className, text) => h("li", { "data-tone": "ok" },
    h("span", { class: className === "clock" ? "bar mark" : "bar", "aria-hidden": "true" }, h("i", { class: className, style: className === "clock" ? { left: "50%" } : { width: "100%" } })), text);
  return h("ul", { class: "legend" }, sample("used", "сожжено"), sample("ahead", "уйдёт к сбросу при худшем темпе"),
    sample("clock", "сколько времени окна прошло: заливка правее риски означает, что жжём быстрее времени"));
}

function freshness({ sub, stale }, now) {
  const success = Date.parse(sub.last_success_at), next = Date.parse(sub.next_attempt_at);
  if (!stale) return h("p", { class: "fresh" }, `обновлено ${ago(success, now)}`);
  const reason = sub.error ? ERRORS[sub.error.code] ?? `ошибка ${sub.error.code}` : "новых данных давно не было";
  return h("p", { class: "fresh", "data-tone": "warn" },
    Number.isFinite(success) ? `Данные от ${when(success, now)}: ${reason}.` : `Данных ещё не было: ${reason}.`,
    next > now && ` Следующая попытка ${when(next, now)}.`);
}

function technical(sub, now, open) {
  const at = value => value ? when(Date.parse(value), now) : "нет";
  const rows = [["Источник", sub.source], ["ID подписки", sub.id], ["Провайдеры в учёте", (sub.opencode_providers ?? []).join(", ") || "нет"],
    ["Последний успех", at(sub.last_success_at)], ["Последняя попытка", at(sub.last_attempt_at)], ["Следующая попытка", at(sub.next_attempt_at)],
    sub.error && ["Ошибка", `${sub.error.code}${sub.error.http_status ? `, HTTP ${sub.error.http_status}` : ""}`]].filter(Boolean);
  return h("details", { "data-key": sub.id, open }, h("summary", null, "Технические данные"),
    h("dl", null, rows.map(([name, value]) => [h("dt", null, name), h("dd", null, value)])));
}

function account(item, now, opened) {
  const { sub, name, plan, pools } = item;
  const notes = [];
  for (const [scope, items] of pools) {
    const short = items.find(i => i.kind.order <= 86400), long = items.find(i => i.kind.key === "week");
    const cost = short && long && long.a.state !== "expired" ? fullWindowCost(short.a, long.a) : null;
    if (!cost) continue;
    const left = Math.floor(cost.left);
    notes.push(h("p", null, `${scope ? `${scope}: п` : "П"}олное окно «${short.title}» съедает около ${decimal(cost.cost, cost.cost < 10 ? 1 : 0)}% недели, остатка хватит ${left ? `на ${count(left, "такое окно", "таких окна", "таких окон")}` : "меньше чем на одно такое окно"}.`));
  }
  const balances = (sub.metrics ?? []).filter(m => m.metric === "balance")
    .map(m => h("p", null, `${METRICS[m.id] ?? m.id}: ${decimal(m.value, 2)}${m.unit === "credits" ? "" : ` ${m.unit}`}`));
  return h("section", { class: "account", id: `account-${sub.id}` },
    h("header", null, icon(sub.provider), h("h2", null, name, plan && ` ${plan}`),
      h("p", { class: "meta" }, sub.account_email ?? "адрес аккаунта не сообщается"), freshness(item, now)),
    pools.length ? pools.map(([scope, items]) => h("div", { class: "pool" }, scope && h("h3", null, scope),
      h("div", { class: "windows" }, items.map(i => panel(i, now)))))
      : h("p", { class: "notice" }, "Провайдер ещё ни разу не сообщил лимиты этой подписки. Они появятся после первого удачного опроса."),
    h("footer", null, notes, balances, technical(sub, now, opened.has(sub.id))));
}

const main = document.getElementById("main"), sync = document.getElementById("sync"), refresh = document.getElementById("refresh");
let data = null, failure = null, loading = false;

function status() {
  const now = Date.now();
  if (failure) {
    sync.dataset.tone = "bad";
    sync.textContent = data ? `${failure} Показан снимок от ${when(data.at, now)}.` : failure;
  } else if (data) {
    delete sync.dataset.tone;
    sync.textContent = `Снимок ${ago(data.at, now)}`;
  }
}

function render() {
  if (!data) return;
  const now = Date.now(), accounts = prepare(data.snapshot, data.insights, now);
  const opened = new Set([...main.querySelectorAll("details[open]")].map(node => node.dataset.key));
  resize.disconnect();
  if (!accounts.length) {
    main.replaceChildren(h("p", { class: "notice" }, "Подписок пока нет. Включите хотя бы одну в конфиге quota-hub, и она появится здесь."));
  } else {
    main.replaceChildren(answer(accounts), overview(accounts, now), legend(),
      ...data.insights ? [] : [h("p", { class: "notice" }, "История расхода сейчас недоступна, поэтому прогноз считается только по среднему темпу.")],
      ...accounts.map(item => account(item, now, opened)),
      h("p", { class: "end" }, "Прогноз берёт два темпа: средний с начала окна и недавний (последний час для 5 часов, сутки для недели, четыре дня для месяца). «Хватит» значит, что укладываются оба. Деньги посчитаны по ценам API, это не счёт провайдера. ",
        h("a", { href: "/v1/quotas" }, "Те же данные в JSON"), "."));
  }
  const bad = accounts.filter(({ pools }) => pools.some(([, items]) => worstTone(items.map(i => i.a)) === "bad")).map(({ name }) => name);
  document.title = bad.length ? `На исходе: ${bad.join(", ")}` : "Квоты";
}

async function getJSON(path) {
  const response = await fetch(path, { cache: "no-store", signal: AbortSignal.timeout(15e3) });
  if (response.status === 401) throw new Error("Сервис требует Bearer-токен, страница работает только при http_auth: none.");
  if (!response.ok) throw new Error(`Сервис ответил ошибкой ${response.status}.`);
  const body = await response.json();
  if (body.schema_version !== 1) throw new Error("Сервис отдаёт незнакомый формат данных.");
  return body;
}

async function load() {
  if (loading) return;
  loading = refresh.disabled = true;
  try {
    const [snapshot, insights] = await Promise.allSettled([getJSON("/v1/quotas"), getJSON("/v1/insights")]);
    if (snapshot.status === "rejected") throw snapshot.reason;
    data = { snapshot: snapshot.value, insights: insights.value ?? null, at: Date.now() };
    failure = null;
    render();
  } catch (error) {
    failure = error instanceof TypeError || error.name === "TimeoutError" ? "Нет связи с сервисом." : error.message;
    if (!data) main.replaceChildren(h("p", { class: "notice" }, "Данные не загрузились. Страница повторит попытку через минуту."));
  } finally {
    loading = refresh.disabled = false;
    main.removeAttribute("aria-busy");
    status();
  }
}

refresh.addEventListener("click", load);
document.addEventListener("visibilitychange", () => { if (!document.hidden && (!data || Date.now() - data.at > REFRESH)) load(); });
setInterval(() => document.hidden || load(), REFRESH);
setInterval(status, 10e3);
load().then(() => { if (location.hash) document.getElementById(location.hash.slice(1))?.scrollIntoView(); });
