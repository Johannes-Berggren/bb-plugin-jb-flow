// Catch up's Later passes: the cards you passed on threads that still wait on
// you (see Later in catch-up-model.ts). Kept in this browser, so a pass holds
// across windows and reloads until it runs out. The deck writes them; the badge,
// the home page and the palette read them to count the same cards.
import { useSyncExternalStore } from "react";
import { pruneLater, type Later } from "./catch-up-model";

const LATER_KEY = "jb-flow:catch-up-later";

function read(): Later {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(LATER_KEY) ?? "{}");
    if (stored === null || typeof stored !== "object" || Array.isArray(stored)) return {};
    const passes: Later = {};
    for (const [threadId, pass] of Object.entries(stored as Record<string, { until?: unknown; attentionAt?: unknown } | null>)) {
      if (typeof pass?.until === "number" && typeof pass.attentionAt === "number") passes[threadId] = { until: pass.until, attentionAt: pass.attentionAt };
    }
    return passes;
  } catch {
    return {};
  }
}

let later: Later = read();
const listeners = new Set<() => void>();
const publish = () => {
  for (const listener of listeners) listener();
};
// Another window passed or took back a card.
if (typeof window !== "undefined") {
  window.addEventListener("storage", (event) => {
    if (event.key !== LATER_KEY) return;
    later = read();
    publish();
  });
}

export const currentLater = () => later;

/** Replace the passes; ones that have run out are dropped on the way. */
export function setLater(next: Later) {
  const kept = pruneLater(next, Date.now());
  if (kept === later) return;
  later = kept;
  try {
    localStorage.setItem(LATER_KEY, JSON.stringify(kept));
  } catch {
    /* The passes still hold for this window. */
  }
  publish();
}

/** Pass a card until `until`, unless the thread moves past `attentionAt` first. */
export const passLater = (threadId: string, until: number, attentionAt: number) => setLater({ ...later, [threadId]: { until, attentionAt } });

/** End these threads' passes: their cards are due again. */
export function endLater(threadIds: Iterable<string>) {
  const ids = new Set(threadIds);
  if (![...ids].some((threadId) => later[threadId] !== undefined)) return;
  setLater(Object.fromEntries(Object.entries(later).filter(([threadId]) => !ids.has(threadId))));
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
export const useLater = () => useSyncExternalStore(subscribe, currentLater);

/** Forget every pass (tests, so one case doesn't see the last one's). */
export function forgetLater() {
  later = {};
  try {
    localStorage.removeItem(LATER_KEY);
  } catch {
    /* Nothing was stored. */
  }
  publish();
}
