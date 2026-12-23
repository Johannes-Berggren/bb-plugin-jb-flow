// The Catch up page and overlay are separate React roots from the window
// reporter. Keep callbacks local and publish only serializable view changes.
import { useLayoutEffect, useRef, useSyncExternalStore } from "react";
import type { DeckAction, DeckView } from "./deck-control";

export type DeckHandlers = Partial<Record<DeckAction, (value: string) => unknown>>;
type Surface = {
  threadId: string | null;
  workspaceId: string | null;
  catchUp: NonNullable<DeckView["catchUp"]>;
  handlers: DeckHandlers;
  answered: () => void;
  canAnswer: boolean;
  isCurrent: () => boolean;
};
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};
let active: { owner: object; key: string; surface: Surface } | null = null;
const notify = () => { for (const listener of listeners) listener(); };

export function useDeckSurface(surface: Surface | null) {
  const owner = useRef({});
  const clear = () => {
    if (active?.owner !== owner.current) return;
    active = null;
    notify();
  };
  useLayoutEffect(() => {
    if (!surface) return clear();
    const key = JSON.stringify({ ...surface, handlers: Object.keys(surface.handlers) });
    const changed = key !== active?.key || active.owner !== owner.current;
    active = { owner: owner.current, key, surface };
    if (changed) notify();
  });
  useLayoutEffect(() => clear, []);
}

export const currentSurface = () => active?.surface ?? null;
export function useActiveSurface() {
  useSyncExternalStore(subscribe, () => active?.key ?? null);
  return currentSurface();
}
