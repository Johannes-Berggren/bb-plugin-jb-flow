import assert from "node:assert/strict";
import { test } from "node:test";
import { bulkResult, neighbourId, pruned, rangeIds, toggled } from "./selection.ts";

const order = ["a", "b", "c", "d", "e"];

test("a range runs from the anchor to the row, either way, both included", () => {
  assert.deepEqual(rangeIds(order, "b", "d"), ["b", "c", "d"]);
  assert.deepEqual(rangeIds(order, "d", "b"), ["b", "c", "d"]);
  assert.deepEqual(rangeIds(order, "c", "c"), ["c"]);
  // No anchor, or one that left the list: just the row.
  assert.deepEqual(rangeIds(order, null, "c"), ["c"]);
  assert.deepEqual(rangeIds(order, "gone", "c"), ["c"]);
});

test("toggling adds or removes one row; neighbours stop at the ends", () => {
  assert.deepEqual([...toggled(new Set(["a"]), "b")], ["a", "b"]);
  assert.deepEqual([...toggled(new Set(["a", "b"]), "a")], ["b"]);
  assert.equal(neighbourId(order, "a", -1), null);
  assert.equal(neighbourId(order, "a", 1), "b");
  assert.equal(neighbourId(order, "e", 1), null);
  assert.equal(neighbourId(order, "gone", 1), null);
});

test("pruning drops rows that left and keeps the same set when none did", () => {
  const selected = new Set(["a", "b"]);
  assert.equal(pruned(selected, () => true), selected);
  assert.deepEqual([...pruned(selected, (id) => id === "b")], ["b"]);
});

test("a bulk result counts what worked and names what didn't", () => {
  const ok = { status: "fulfilled", value: null } as const;
  const failed = { status: "rejected", reason: new Error("offline") } as const;
  const title = (id: string) => `Thread ${id}`;
  assert.deepEqual(bulkResult({ done: "Archived", verb: "archive" }, ["a", "b"], [ok, ok], title), { ok: "Archived 2 threads.", error: null });
  assert.deepEqual(bulkResult({ done: "Archived", verb: "archive" }, ["a", "b"], [ok, failed], title), {
    ok: "Archived 1 thread.",
    error: "Couldn't archive “Thread b”.",
  });
  assert.equal(bulkResult({ done: "Marked", verb: "mark", after: " read" }, ["a"], [ok], title).ok, "Marked 1 thread read.");
  const ids = ["a", "b", "c", "d", "e"];
  assert.deepEqual(bulkResult({ done: "Moved", verb: "move" }, ids, ids.map(() => failed), title), {
    ok: null,
    error: "Couldn't move “Thread a”, “Thread b”, “Thread c” and 2 more.",
  });
});
