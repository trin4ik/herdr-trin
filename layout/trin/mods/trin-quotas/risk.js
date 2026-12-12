import { assess, windowStart, HOUR, DAY } from "./forecast.js";
import { primaryWindow, updatedLabel } from "./metrics.js";

// Wording and colors of the forecast. The math is forecast.js, a copy of the
// quota-hub page's file: a test keeps both identical.
export const VERDICTS = {
  counter: "", unlimited: "Без лимита", unknown: "Нет данных", expired: "Ждём данные", spent: "Исчерпан",
  nearly: "Почти исчерпан", short: "Не хватит", risk: "Может не хватить", tight: "Впритык",
  early: "Только началось", untouched: "Свободно", enough: "Хватит", unmeasured: "",
};
const RANK = { idle: 0, ok: 1, warn: 2, bad: 3 };
export const toneColor = (t, tone) => ({ bad: t.ansi1, warn: t.ansi3, ok: t.ansi2 })[tone] ?? t.dim;

// Rows redraw on every hover; the forecast changes once a minute at most.
const cache = new WeakMap();
export function risk(window, subscription, now) {
  const at = Date.parse(now), minute = Math.floor(at / 60e3), kept = cache.get(window);
  if (kept?.minute === minute && kept.subscription === subscription) return kept.result;
  const span = { started_at: window.startedAt, reset_at: window.resetsAt, duration_seconds: window.durationSeconds, period: window.period };
  const reset = Date.parse(window.resetsAt), start = windowStart(span, Number.isFinite(reset) ? reset : null);
  // History may outlive a failed refresh: points of the previous window do not count.
  const points = (window.history ?? []).filter(([seconds]) => start == null || seconds * 1000 >= start - 120e3);
  const result = assess({ metric: window.metric, limited: window.limited, used_percent: window.usedPercent,
    remaining_percent: window.remainingPercent, observed_at: window.observedAt, window: span },
  { last_success_at: subscription.observedAt, stale: subscription.stale, stale_after: subscription.staleAfter }, { points }, at);
  cache.set(window, { minute, subscription, result });
  return result;
}

const shortName = ({ period, durationSeconds: seconds }) => period === "month" ? "мес" : period === "week" || seconds === 604800 ? "нед"
  : period === "day" || seconds === 86400 ? "сут" : seconds > 0 && seconds % 3600 === 0 ? `${seconds / 3600}ч` : "др.";

// The row draws one window. Another one in worse shape must not stay hidden.
export function hiddenRisk(subscription, now) {
  const primary = primaryWindow(subscription);
  if (!primary) return null;
  let worst = null, rank = Math.max(RANK.ok, RANK[risk(primary, subscription, now).tone]);
  for (const window of subscription.windows) {
    const { tone } = risk(window, subscription, now);
    if (window !== primary && RANK[tone] > rank) { worst = { window, tone, label: shortName(window) }; rank = RANK[tone]; }
  }
  return worst;
}

export function duration(ms) {
  const minutes = Math.max(0, Math.round(ms / 60e3));
  const days = Math.floor(minutes / 1440), hours = Math.floor(minutes % 1440 / 60), rest = minutes % 60;
  return [days && `${days}д`, hours && `${hours}ч`, !days && rest && `${rest}м`].filter(Boolean).join(" ") || "0м";
}

const WEEKDAYS = ["вс", "пн", "вт", "ср", "чт", "пт", "сб"];
export function moment(at, now) {
  const [day, time] = updatedLabel(new Date(at).toISOString()).replace(" МСК", "").split(", ");
  if (updatedLabel(new Date(now).toISOString()).startsWith(day)) return time;
  return Math.abs(at - now) < 6 * DAY ? `${WEEKDAYS[new Date(at + 3 * HOUR).getUTCDay()]} ${time}` : `${day.slice(0, 5)} ${time}`;
}

const rate = (perMs, unit) => { const v = perMs * unit; return `${Number(v.toFixed(v < 10 ? 1 : 0))}%`; };

/** Label, value and tooltip lines that explain the verdict; empty when there is nothing to forecast. */
export function riskRows(a, now) {
  if (a.high == null && a.state !== "early") return [];
  const at = Date.parse(now), unit = a.duration <= DAY ? HOUR : DAY, per = unit === HOUR ? "в час" : "в день";
  const rows = [];
  if (a.runsOut != null) {
    const early = duration(a.reset - a.runsOut), passed = a.runsOut <= at;
    rows.push([a.state === "risk" ? "Может кончиться" : passed ? "Должен кончиться" : "Кончится",
      `${moment(a.runsOut, at)} · за ${early} до сброса`,
      a.state !== "risk" ? "Лимит не доживёт до сброса ни средним, ни недавним темпом."
        : a.recentIsWorse ? "Так будет, если жечь недавним темпом. Средним темпом лимита хватит."
          : "Так было бы при среднем темпе. Недавно расход ниже, поэтому может хватить."]);
  } else if (a.high != null) {
    const low = Math.round(a.low), high = Math.round(a.high);
    rows.push(["К сбросу уйдёт", high - low < 3 ? `≈ ${high}%` : `${low}–${high}%`, "Прогноз по среднему и недавнему темпу"]);
  }
  // Less than one unit before the reset "per day" says nothing.
  const safe = a.safeRate != null && a.reset - at >= unit ? rate(a.safeRate, unit) : null;
  const pace = a.recentRate ?? a.averageRate;
  if (a.high != null && pace != null) {
    rows.push(["Темп", `${rate(pace, unit)} ${per}${safe ? ` · можно ${safe}` : ""}`, [
      a.recentRate != null ? `За последние ${duration(a.recentSpan)}: ${rate(a.recentRate, unit)} ${per}` : null,
      a.averageRate != null ? `В среднем с начала окна: ${rate(a.averageRate, unit)} ${per}` : null,
      safe ? `Чтобы хватило до сброса: не больше ${safe} ${per}` : null].filter(Boolean).join("\n")]);
  } else if (safe) rows.push(["Можно тратить", `${safe} ${per}`, "Чтобы хватило до сброса"]);
  return rows;
}
