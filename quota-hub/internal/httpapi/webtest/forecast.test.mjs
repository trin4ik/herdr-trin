import test from "node:test";
import assert from "node:assert/strict";
import { assess, fullWindowCost, windowStart, worstTone, HOUR, DAY } from "../web/forecast.js";

const NOW = Date.parse("2026-11-10T12:00:00Z");
const iso = at => new Date(at).toISOString();
const sub = { stale: false, stale_after: iso(NOW + HOUR), last_success_at: iso(NOW) };
const week = (used, passedDays, extra = {}) => ({
  id: "week", metric: "quota", used_percent: used, observed_at: iso(NOW),
  window: { period: "week", duration_seconds: 604800, reset_at: iso(NOW + (7 - passedDays) * DAY) }, ...extra,
});
const points = list => ({ points: list.map(([at, used]) => [at / 1000, used]), previous: [] });

test("an even pace below the limit is enough", () => {
  const a = assess(week(30, 3.5), sub, null, NOW);
  assert.equal(a.state, "enough");
  assert.ok(Math.abs(a.high - 60) < 0.01 && a.runsOut === null);
  assert.ok(Math.abs(a.safeRate * DAY - 20) < 0.01);
});

test("both paces above the limit: names the moment it runs out", () => {
  const start = NOW - 3.5 * DAY;
  const a = assess(week(80, 3.5), sub, points([[start, 0], [NOW - DAY, 60], [NOW, 80]]), NOW);
  assert.equal(a.state, "short");
  assert.ok(Math.abs(a.runsOut - (NOW + DAY)) < 1000); // 20% left at 20% per day
});

test("only one pace above the limit is a risk and tells which", () => {
  const start = NOW - 3.5 * DAY;
  const hot = assess(week(40, 3.5), sub, points([[start, 0], [NOW - DAY, 10], [NOW, 40]]), NOW);
  assert.deepEqual([hot.state, hot.recentIsWorse], ["risk", true]);
  const calm = assess(week(60, 3.5), sub, points([[start, 0], [NOW - DAY, 60], [NOW, 60]]), NOW);
  assert.deepEqual([calm.state, calm.recentIsWorse], ["risk", false]);
});

test("a passed reset never becomes a fresh quota", () => {
  const quota = week(80, 3);
  quota.window.reset_at = iso(NOW - HOUR);
  const a = assess(quota, sub, null, NOW);
  assert.deepEqual([a.state, a.tone, a.high], ["expired", "idle", null]);
});

test("edge states", () => {
  assert.equal(assess(week(100, 2), sub, null, NOW).state, "spent");
  assert.equal(assess(week(97, 6.9), sub, null, NOW).state, "nearly");
  assert.equal(assess(week(0, 1), sub, null, NOW).state, "untouched");
  assert.equal(assess(week(2, 0.1), sub, null, NOW).state, "early");
  assert.equal(assess(week(null, 1), sub, null, NOW).state, "unknown");
  assert.equal(assess(week(100, 1, { limited: false }), sub, null, NOW).state, "unlimited");
  assert.equal(assess(week(null, 1, { remaining_percent: 70 }), sub, null, NOW).used, 30);
  assert.equal(assess({ id: "x", used_percent: 40, window: {} }, sub, null, NOW).state, "unmeasured");
  assert.equal(assess({ id: "x", used_percent: 0, window: { duration_seconds: 18000, reset_at: null } }, sub, null, NOW).state, "untouched");
});

test("stale data is extrapolated from the observation, not from now", () => {
  const a = assess(week(50, 4, { observed_at: iso(NOW - DAY) }), { ...sub, stale: true }, null, NOW);
  assert.equal(a.stale, true);
  assert.ok(Math.abs(a.averageRate * DAY - 50 / 3) < 0.01);
});

test("a refill inside the window restarts the pace, small dips do not", () => {
  const start = NOW - 4 * DAY;
  const refill = assess(week(20, 4), sub, points([[start, 0], [NOW - 2.1 * DAY, 90], [NOW - 2 * DAY, 0], [NOW, 20]]), NOW);
  assert.ok(Math.abs(refill.averageRate * DAY - 10) < 0.01);
  const dip = assess(week(40, 4), sub, points([[start, 0], [NOW - 2 * DAY, 21], [NOW - 1.9 * DAY, 20], [NOW, 40]]), NOW);
  assert.ok(Math.abs(dip.averageRate * DAY - 10) < 0.01);
});

test("a month starts one calendar month before the reset", () => {
  const start = windowStart({ period: "month" }, Date.parse("2026-03-31T10:00:00Z"));
  assert.equal(iso(start), "2026-02-28T10:00:00.000Z");
});

test("price of a full short window in the long one", () => {
  const start = NOW - 3 * DAY;
  const long = assess(week(30, 3), sub, points([[start, 0], [NOW, 30]]), NOW);
  const window = { first_seen_at: iso(NOW - DAY), last_seen_at: iso(NOW - DAY + 4 * HOUR), peak_percent: 100 };
  const short = { state: "enough", used: 50, duration: 5 * HOUR, previous: [window, { ...window, first_seen_at: iso(start - DAY) }] };
  const { cost, left } = fullWindowCost(short, long);
  assert.ok(Math.abs(cost - 20) < 0.01 && Math.abs(left - 3.5) < 0.01);
  assert.equal(fullWindowCost({ ...short, previous: [], used: 10 }, long), null);
});

test("the worst window decides for the account", () => {
  assert.equal(worstTone([{ tone: "ok" }, { tone: "bad" }, { tone: "idle" }]), "bad");
  assert.equal(worstTone([]), "idle");
});
