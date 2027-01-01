// Catch up's counts: cards handled per day, by outcome, and the time they took
// (see Counts in catch-up-model.ts). Kept in this browser and sent nowhere. The
// deck writes them; its end screen reads the last week.
import { useSyncExternalStore } from "react";
import { countCard, pruneCounts, type Counts, type DayCount, type Outcome } from "./catch-up-model";

export const COUNTS_KEY = "jb-flow:catch-up-counts";

const whole = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;

/** What's stored; null when this browser keeps nothing for us. */
function read(): Counts | null {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(COUNTS_KEY) ?? "{}");
    if (stored === null || typeof stored !== "object" || Array.isArray(stored)) return {};
    const counts: Counts = {};
    for (const [day, value] of Object.entries(stored as Record<string, Partial<DayCount> | null>)) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !whole(value?.cards) || !whole(value.ms)) continue;
      const outcomes: DayCount["outcomes"] = {};
      for (const [outcome, count] of Object.entries(value.outcomes ?? {})) if (whole(count)) outcomes[outcome as Outcome] = count;
      counts[day] = { cards: value.cards, ms: value.ms, outcomes };
    }
    return counts;
  } catch {
    return null;
  }
}

let counts: Counts = read() ?? {};
const listeners = new Set<() => void>();
const publish = () => {
  for (const listener of listeners) listener();
};
// Another window handled a card.
if (typeof window !== "undefined") {
  window.addEventListener("storage", (event) => {
    if (event.key !== COUNTS_KEY) return;
    counts = read() ?? counts;
    publish();
  });
}

/** Count handled cards, or take them back after an undo (negative `by`). */
export function addCount(outcome: Outcome, ms: number | null, by = 1) {
  const now = Date.now();
  // Another window may have counted since this one last read.
  const next = pruneCounts(countCard(read() ?? counts, now, outcome, ms, by), now);
  counts = next;
  try {
    localStorage.setItem(COUNTS_KEY, JSON.stringify(next));
  } catch {
    /* The counts still hold for this window. */
  }
  publish();
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
export const useCounts = () => useSyncExternalStore(subscribe, () => counts);

/** Forget every count (tests, so one case doesn't see the last one's). */
export function forgetCounts() {
  counts = {};
  try {
    localStorage.removeItem(COUNTS_KEY);
  } catch {
    /* Nothing was stored. */
  }
  publish();
}
