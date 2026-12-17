import "./timeline-activity.css";

const ROW = "[data-timeline-row-id]";
const GROUP = '[data-timeline-row-id*=":work-summary:"]';
/** bb's shimmer marks live work: data-motion="shine" since bb 0.52, the animate-shine class before. */
const LIVE = '[data-motion="shine"], .bb-motion-shine, .animate-shine';
/** How long a condensed group holds while no step shimmers. Between two steps nothing is live while the
 *  agent thinks, often for seconds (4 s on Haiku in a test run); letting go then would expand the group
 *  and condense it again, and the timeline would jump. A finished turn needs no timer: bb folds the
 *  bundle away and its rows go. The limit only hands a stopped turn back to bb's own view. */
export const HOLD_MS = 5 * 60_000;

type Entry = { button: HTMLButtonElement; expanded: boolean; hidden: Set<HTMLElement>; idleSince: number | null };

/** A finished step that is safe to fold away: dimmed by bb, not failed, and not opened by you. */
function isPast(row: HTMLElement) {
  return !!row.querySelector(".opacity-40") &&
    !row.querySelector(`${LIVE}, .text-destructive-text, [role=alert]`) &&
    !/\b(error|failed|interrupted|denied)\b/i.test(row.textContent ?? "") &&
    !row.querySelector('[aria-expanded="true"], input, textarea, [role="dialog"]');
}

/** Enhance native activity bundles without moving React nodes or replacing controls. */
export function mountTimelineActivity({ signal, holdMs = HOLD_MS }: { signal: AbortSignal; holdMs?: number }) {
  if (signal.aborted) return;
  const entries = new Map<HTMLElement, Entry>();
  let frame: number | undefined;
  let holdTimer: ReturnType<typeof setTimeout> | undefined;
  const clear = (group: HTMLElement) => {
    entries.get(group)?.button.remove();
    entries.delete(group);
    group.removeAttribute("data-jb-flow-trace");
    group.querySelectorAll("[data-jb-flow-trace-past]").forEach(row => row.removeAttribute("data-jb-flow-trace-past"));
  };
  const sync = () => {
    frame = undefined;
    const enabled = document.documentElement.classList.contains("jb-flow-shell");
    for (const group of entries.keys()) if (!enabled || !group.isConnected) clear(group);
    if (!enabled) return;
    const now = performance.now();
    let nextCheck = Infinity;
    document.querySelectorAll<HTMLElement>(GROUP).forEach(group => {
      const children = Array.from(group.querySelectorAll<HTMLElement>(ROW)).filter(row => row.parentElement?.closest(ROW) === group);
      // Unknown structures fall back to the native UI.
      const live = children.some(row => row.querySelector(LIVE));
      let entry = entries.get(group);
      let past: HTMLElement[] = [];
      if (live) {
        past = children.filter(isPast);
        if (entry) entry.idleSince = null;
      } else if (entry) {
        // Hold what is already folded, and fold nothing new: the step that just finished stays in view.
        entry.idleSince ??= now;
        const left = entry.idleSince + holdMs - now;
        if (left > 0) {
          const hidden = entry.hidden;
          past = children.filter(row => hidden.has(row) && isPast(row));
          nextCheck = Math.min(nextCheck, left);
        }
      }
      if (!past.length) { clear(group); return; }
      if (!entry) {
        const button = document.createElement("button");
        button.type = "button";
        button.dataset.jbFlowTraceToggle = "";
        entry = { button, expanded: false, hidden: new Set(), idleSince: null };
        const state = entry;
        button.addEventListener("click", () => { state.expanded = !state.expanded; sync(); });
        entries.set(group, entry);
        group.append(button);
      }
      entry.hidden = new Set(past);
      for (const row of children) {
        if (entry.hidden.has(row)) row.setAttribute("data-jb-flow-trace-past", "");
        else row.removeAttribute("data-jb-flow-trace-past");
      }
      group.dataset.jbFlowTrace = entry.expanded ? "expanded" : "compact";
      if (entry.button.getAttribute("aria-expanded") !== String(entry.expanded))
        entry.button.setAttribute("aria-expanded", String(entry.expanded));
      const label = `${entry.expanded ? "Hide" : "Show"} trace · ${past.length} earlier ${past.length === 1 ? "step" : "steps"}`;
      if (entry.button.textContent !== label) entry.button.textContent = label;
    });
    // A held group must let go when its hold ends, even if nothing else changes on the page.
    if (holdTimer !== undefined) clearTimeout(holdTimer);
    holdTimer = nextCheck < Infinity ? setTimeout(() => { holdTimer = undefined; schedule(); }, nextCheck + 1) : undefined;
  };
  const schedule = () => { if (frame === undefined) frame = requestAnimationFrame(sync); };
  const observer = new MutationObserver(schedule);
  observer.observe(document.body, {
    childList: true, subtree: true, characterData: true, attributes: true,
    attributeFilter: ["class", "aria-expanded", "data-motion"],
  });
  const rootObserver = new MutationObserver(schedule);
  rootObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
  sync();
  const cleanup = () => {
    observer.disconnect(); rootObserver.disconnect();
    if (frame !== undefined) cancelAnimationFrame(frame);
    if (holdTimer !== undefined) clearTimeout(holdTimer);
    for (const group of entries.keys()) clear(group);
  };
  signal.addEventListener("abort", cleanup, { once: true });
  return () => { cleanup(); signal.removeEventListener("abort", cleanup); };
}
