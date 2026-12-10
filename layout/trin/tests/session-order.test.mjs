import assert from "node:assert/strict";
import test from "node:test";
import { orderedSessions, moveSession, withNewSessions } from "../mods/trin-agents/order.js";

const rows = ids => ids.map(id => ({ id }));

test("a new session goes to the end once and then keeps its place whatever its activity", () => {
  let order = ["a", "b"];
  order = withNewSessions(order, rows(["c", "a", "b"]));
  assert.deepEqual(order, ["a", "b", "c"]);
  assert.equal(withNewSessions(order, rows(["c", "b", "a"])), order);
  order = withNewSessions(order, rows(["d", "c", "b", "a"]));
  // The snapshot arrives in recency order; the list does not follow it.
  assert.deepEqual(orderedSessions(rows(["d", "c", "b", "a"]), order).map(r => r.id), ["a", "b", "c", "d"]);
  order = moveSession(rows(["a", "b", "c", "d"]), order, "d", "a", false);
  assert.deepEqual(orderedSessions(rows(["c", "a", "d", "b"]), withNewSessions(order, rows(["c", "a", "d", "b"]))).map(r => r.id),
    ["d", "a", "b", "c"]);
});

test("the saved order forgets the oldest hidden sessions, never the shown ones", () => {
  const old = Array.from({ length: 400 }, (_, i) => `old${i}`);
  const order = withNewSessions(["old0", ...old.slice(1)], rows(["old0", "new"]));
  assert.equal(order.length, 400);
  assert.equal(order[0], "old0");
  assert.equal(order.at(-1), "new");
  assert.ok(!order.includes("old1"));
});
