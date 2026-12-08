import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

const src = fs.readFileSync(new URL("../mods/trin-agents/metrics.js", import.meta.url), "utf8");
const { formatTokens, formatActiveTime, modelLabel, WorkingClock } = await import(`data:text/javascript,${encodeURIComponent(src)}`);

test("context tokens use compact units with exact values left to tooltips", () => {
  assert.equal(formatTokens(272000), "272k");
  assert.equal(formatTokens(36774917), "36.8m");
  assert.equal(formatTokens(999999), "1m");
  assert.equal(formatTokens(1200000000), "1.2b");
  assert.equal(formatTokens(0), "0");
  assert.equal(formatTokens(undefined), "—");
});

test("active duration is elapsed work, not status age", () => {
  assert.equal(formatActiveTime(0), "00:00");
  assert.equal(formatActiveTime(34000), "00:34");
  assert.equal(formatActiveTime(272000), "04:32");
  assert.equal(formatActiveTime(3599000), "59:59");
  assert.equal(formatActiveTime(3600000), "1:00:00");
  assert.equal(formatActiveTime(3720000), "1:02:00");
  assert.equal(formatActiveTime(3721000), "1:02:01");
  assert.equal(formatActiveTime(90061000), "25:01:01");
  assert.equal(formatActiveTime(null), "—");
});

test("model labels retain family and version", () => {
  assert.equal(modelLabel("gpt-6.1-sol-fast"), "6.1 Sol Fast");
  assert.equal(modelLabel("claude-opus-5-5"), "Opus 5.5");
  assert.equal(modelLabel(null), "—");
});

const agent = { id: "local/ses_1", title: "Task", status: "working" };
const history = { durationReady: true, durationMs: 10000 };
const sample = (clock, when, row = agent, meta = history) => clock.sync([{ ...row, metrics: { meta } }], when);

test("working counts every second even with no open assistant step", () => {
  const clock = new WorkingClock();
  for (let second = 0; second <= 5; second++) {
    sample(clock, second * 1000);
    assert.equal(clock.value(agent.id), 10000 + second * 1000);
  }
});

test("stale SSE, timing errors and lower snapshots cannot freeze or rewind working time", () => {
  const clock = new WorkingClock();
  sample(clock, 0);
  sample(clock, 2000, agent, { ...history, durationMs: 5000, stale: true });
  assert.equal(clock.value(agent.id), 12000);
  sample(clock, 5000, agent, { durationError: "unavailable" });
  assert.equal(clock.value(agent.id), 15000);
  sample(clock, 10000, agent, null);
  assert.equal(clock.value(agent.id), 20000);
});

test("loading history never stops the locally observed working clock", () => {
  const clock = new WorkingClock();
  sample(clock, 0, agent, null);
  assert.equal(clock.value(agent.id), 0);
  sample(clock, 3000, agent, { durationReady: false });
  assert.equal(clock.value(agent.id), 3000);
  sample(clock, 4000);
  assert.equal(clock.value(agent.id), 10000);
  sample(clock, 5000);
  assert.equal(clock.value(agent.id), 11000);
});

test("idle and blocked stop, then working resumes without counting the idle gap", () => {
  const clock = new WorkingClock();
  sample(clock, 0);
  sample(clock, 2000, { ...agent, status: "idle" });
  assert.equal(clock.value(agent.id), 12000);
  sample(clock, 100000, { ...agent, status: "blocked" });
  assert.equal(clock.value(agent.id), 12000);
  sample(clock, 200000);
  sample(clock, 201000);
  assert.equal(clock.value(agent.id), 13000);
});

test("a delayed render counts all elapsed working time, not just timer callbacks", () => {
  const clock = new WorkingClock();
  sample(clock, 0);
  sample(clock, 120000);
  assert.equal(clock.value(agent.id), 130000);
});

test("rename or reattachment preserves time; another session has its own clock", () => {
  const clock = new WorkingClock();
  sample(clock, 0);
  sample(clock, 2000, { ...agent, title: "Renamed", terminal: "other-pane" });
  assert.equal(clock.value(agent.id), 12000);
  sample(clock, 3000, { ...agent, id: "local/ses_2" }, { ...history, durationMs: 500 });
  assert.equal(clock.value("local/ses_2"), 500);
  assert.equal(clock.value(agent.id), null);
  clock.sync([], 4000);
  assert.equal(clock.value("local/ses_2"), null);
});

test("turn time ticks from the running snapshot, settles at last completion, and resets on a new prompt", () => {
  const clock = new WorkingClock();
  const turn = { durationMode: "turn", durationStartedAt: 90000, durationReady: true, durationMs: 8000 };
  sample(clock, 0, agent, turn);
  assert.equal(clock.value(agent.id), 8000);
  sample(clock, 3000, agent, turn);
  assert.equal(clock.value(agent.id), 11000);
  sample(clock, 5000, { ...agent, status: "idle" }, { ...turn, durationMs: 11500 });
  sample(clock, 60000, { ...agent, status: "idle" }, { ...turn, durationMs: 11500 });
  assert.equal(clock.value(agent.id), 11500);
  sample(clock, 65000, agent, { ...turn, durationStartedAt: 155000, durationMs: 200 });
  assert.equal(clock.value(agent.id), 200);
});
