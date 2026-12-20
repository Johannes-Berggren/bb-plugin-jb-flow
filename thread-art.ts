// BB allows up to eight open panes. Keep designs attached to threads across
// focus changes, moves and reordering, even if two IDs prefer the same design.
export const DESIGN_COUNT = 8;

type Pane = { paneId: string; threadId: string | null };

function preferredDesign(id: string): number {
  let seed = 0;
  for (const char of id) seed = Math.imul(31, seed) + char.charCodeAt(0);
  return ((seed ^ (seed >>> 16)) >>> 0) % DESIGN_COUNT;
}

export function assignDesigns(ids: readonly string[], previous: ReadonlyMap<string, number>) {
  const designs = new Map<string, number>();
  const used = new Set<number>();
  const threads = [...new Set(ids)].sort();
  for (const id of threads) {
    const slot = previous.get(id);
    if (slot !== undefined && !used.has(slot)) {
      designs.set(id, slot);
      used.add(slot);
    }
  }
  for (const id of threads) {
    if (designs.has(id)) continue;
    let slot = preferredDesign(id);
    while (used.size < DESIGN_COUNT && used.has(slot)) slot = (slot + 1) % DESIGN_COUNT;
    designs.set(id, slot);
    used.add(slot);
  }
  return designs;
}

export function designProperties(slot: number) {
  return ["view", "guest", "arrival", "dock", "pace", "tint"].map(
    key => `--jf-thread-${key}:var(--art-${key}-${slot})`,
  ).join(";");
}

export function designRules(panes: readonly Pane[], designs: ReadonlyMap<string, number>) {
  return panes.flatMap(({ paneId, threadId }) => {
    if (!threadId) return [];
    const slot = designs.get(threadId);
    if (slot === undefined) return [];
    const id = paneId.replace(/["\\]/g, "\\$&");
    const selector = panes.length === 1
      ? "[data-split-pane-id]"
      : `:is([data-split-pane-id="${id}"], [data-jf-pane-id="${id}"])`;
    return [`html.jb-flow-shell.jf-glow ${selector}{${designProperties(slot)}}`];
  }).join("\n");
}
