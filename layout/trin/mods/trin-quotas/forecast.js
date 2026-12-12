// Will a quota window last until its reset? Pure functions, no DOM.
// Times are epoch milliseconds, rates are percent per millisecond.
export const HOUR = 3600e3, DAY = 24 * HOUR;

const number = value => typeof value === "number" && Number.isFinite(value) ? value : null;
const time = value => {
  const parsed = typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(parsed) ? parsed : null;
};

// A calendar month before the reset, clamped to the last day of a shorter month.
function monthBefore(reset) {
  const date = new Date(reset), day = date.getUTCDate();
  date.setUTCDate(1);
  date.setUTCMonth(date.getUTCMonth() - 1);
  const last = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
  date.setUTCDate(Math.min(day, last));
  return date.getTime();
}

export function windowStart(window, reset) {
  const started = time(window?.started_at);
  if (started != null) return started;
  if (reset == null) return null;
  const seconds = number(window?.duration_seconds);
  if (seconds > 0) return reset - seconds * 1000;
  if (window?.period === "month") return monthBefore(reset);
  if (window?.period === "week") return reset - 7 * DAY;
  if (window?.period === "day") return reset - DAY;
  return null;
}

// "Recent" must outlive a coffee break in a five-hour window and a night in a weekly one.
export const recentSpan = duration => duration <= DAY ? duration / 5 : duration / 7;

// A provider may hand the quota back inside the same window; small dips are only
// measurement noise. Pace counts from the last real refill.
function afterRefill(points) {
  for (let i = points.length - 1; i > 0; i--) {
    if (points[i - 1].used - points[i].used >= 10) return points.slice(i);
  }
  return points;
}

function recentRate(points, at, used, span) {
  const from = at - span;
  if (!points.length || points[0].at > from) return null;
  let base = points[0];
  for (const point of points) {
    if (point.at > from) break;
    base = point;
  }
  return Math.max(0, used - base.used) / span;
}

/**
 * @param quota        window from /v1/quotas
 * @param subscription its subscription
 * @param history      the same window from /v1/insights, optional
 * @param now          epoch milliseconds
 */
export function assess(quota, subscription, history, now) {
  const left = number(quota.remaining_percent);
  const used = number(quota.used_percent) ?? (left == null ? null : 100 - left);
  const reset = time(quota.window?.reset_at), start = windowStart(quota.window, reset);
  const at = Math.min(now, time(quota.observed_at) ?? time(subscription.last_success_at) ?? now);
  const staleAfter = time(subscription.stale_after);
  const points = (history?.points ?? []).map(([seconds, value]) => ({ at: seconds * 1000, used: value }));
  const duration = reset != null && start != null ? reset - start : null;
  const result = {
    used, reset, start, at, duration, points, previous: history?.previous ?? [],
    stale: subscription.stale === true || (staleAfter != null && now >= staleAfter),
    elapsed: duration > 0 ? Math.min(1, Math.max(0, (now - start) / duration)) : null,
    averageRate: null, recentRate: null, recentSpan: duration > 0 ? recentSpan(duration) : null,
    safeRate: null, low: null, high: null, runsOut: null, recentIsWorse: false,
  };
  const verdict = (state, tone) => Object.assign(result, { state, tone });

  if (quota.metric === "counter") return verdict("counter", "idle");
  if (quota.limited === false) return verdict("unlimited", "ok");
  if (used == null) return verdict("unknown", "idle");
  // A passed reset never fabricates renewed quota: wait for the next snapshot.
  if (reset != null && reset <= now) return verdict("expired", "idle");
  if (used >= 99.5) return verdict("spent", "bad");
  if (reset != null) result.safeRate = (100 - used) / (reset - now);
  if (used === 0) return verdict("untouched", "ok");
  if (!(duration > 0) || at <= start) return verdict(used >= 95 ? "nearly" : "unmeasured", used >= 95 ? "bad" : used >= 80 ? "warn" : "ok");

  const segment = afterRefill(points), refilled = segment.length < points.length;
  const from = refilled ? segment[0].at : start, base = refilled ? segment[0].used : 0;
  const observed = (at - from) / duration;
  if (observed > 0) result.averageRate = Math.max(0, used - base) / (at - from);
  result.recentRate = recentRate(segment, at, used, result.recentSpan);

  if (used < 95 && used < 15 && observed < 0.06) return verdict("early", "ok");

  const rates = [result.averageRate, result.recentRate].filter(rate => rate != null);
  if (!rates.length) return verdict(used >= 95 ? "nearly" : "unmeasured", used >= 95 ? "bad" : "warn");
  const slow = Math.min(...rates), fast = Math.max(...rates);
  result.low = used + slow * (reset - at);
  result.high = used + fast * (reset - at);
  result.recentIsWorse = result.recentRate != null && result.recentRate === fast;
  if (result.high >= 100) {
    // When every pace overshoots, the latest one is the best guess of "when".
    const rate = result.low >= 100 ? result.recentRate ?? fast : fast;
    result.runsOut = at + (100 - used) / rate;
  }
  if (used >= 95) return verdict("nearly", "bad");
  if (result.low >= 100) return verdict("short", "bad");
  if (result.high >= 100) return verdict("risk", "warn");
  if (result.high >= 90) return verdict("tight", "warn");
  return verdict("enough", "ok");
}

// How much of the long window one fully burnt short window costs, from the
// windows already spent in it. Null until there is enough use to divide by.
export function fullWindowCost(short, long) {
  if (!(long.duration >= 6 * DAY) || long.duration > 8 * DAY || !(short.duration <= DAY) || !(long.used >= 5)) return null;
  if (!long.points.length || long.points[0].at - long.start > DAY / 2) return null;
  let burnt = short.state === "expired" ? 0 : short.used ?? 0;
  for (const window of short.previous) {
    if (Date.parse(window.first_seen_at) >= long.start && Date.parse(window.last_seen_at) <= long.reset) burnt += window.peak_percent;
  }
  if (burnt < 40) return null;
  const cost = long.used / burnt * 100;
  return { cost, left: (100 - long.used) / cost };
}

const RANK = { bad: 3, warn: 2, ok: 1, idle: 0 };
export const worstTone = list => list.reduce((worst, item) => RANK[item.tone] > RANK[worst] ? item.tone : worst, "idle");
