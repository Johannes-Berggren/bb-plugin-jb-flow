// Selecting several Triage rows at once: which rows a click or key adds, and
// what a bulk action reports. Pure (no React) so node:test covers it.

/** One row in or out. */
export function toggled(selected: ReadonlySet<string>, id: string): Set<string> {
  const next = new Set(selected);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  return next;
}

/**
 * The rows from the anchor to this one, both included, in the list's order.
 * Without an anchor still in the list, just this row.
 */
export function rangeIds(order: readonly string[], anchor: string | null, id: string): string[] {
  const to = order.indexOf(id);
  const from = anchor === null ? -1 : order.indexOf(anchor);
  if (to === -1) return [id];
  if (from === -1) return [id];
  return order.slice(Math.min(from, to), Math.max(from, to) + 1);
}

/** The row next to this one in the list, for Shift+J/K; null at either end. */
export function neighbourId(order: readonly string[], id: string, step: 1 | -1): string | null {
  const index = order.indexOf(id);
  if (index === -1) return null;
  return order[index + step] ?? null;
}

/** Drops rows that left the list; the same set when none did, so React keeps it. */
export function pruned(selected: ReadonlySet<string>, exists: (id: string) => boolean): ReadonlySet<string> {
  for (const id of selected) {
    if (!exists(id)) return new Set([...selected].filter(exists));
  }
  return selected;
}

const threadsWord = (count: number) => (count === 1 ? "1 thread" : `${count} threads`);

/**
 * What a bulk action says: how many it did, and which it couldn't, by title.
 * `done` is the past tense ("Archived"), `verb` the infinitive ("archive"),
 * `after` what follows the count ("Marked 3 threads read").
 */
export function bulkResult(
  { done, verb, after = "" }: { done: string; verb: string; after?: string },
  ids: readonly string[],
  results: readonly PromiseSettledResult<unknown>[],
  titleOf: (id: string) => string,
): { ok: string | null; error: string | null } {
  const failed = ids.filter((_, index) => results[index]?.status === "rejected");
  const succeeded = ids.length - failed.length;
  const names = failed.slice(0, 3).map((id) => `“${titleOf(id)}”`).join(", ");
  const more = failed.length > 3 ? ` and ${failed.length - 3} more` : "";
  return {
    ok: succeeded > 0 ? `${done} ${threadsWord(succeeded)}${after}.` : null,
    error: failed.length > 0 ? `Couldn't ${verb} ${names}${more}.` : null,
  };
}
