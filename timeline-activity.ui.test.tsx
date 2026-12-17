import { afterEach, expect, it } from "vitest";
import { mountTimelineActivity } from "./timeline-activity";

let controller: AbortController;
afterEach(() => { controller?.abort(); document.body.innerHTML = ""; document.documentElement.classList.remove("jb-flow-shell"); });
const tick = (ms = 45) => new Promise(resolve => setTimeout(resolve, ms));
// bb 0.52 marks live work with data-motion="shine"; older builds used the animate-shine class.
const SHINE = 'class="bb-motion-shine" data-motion="shine"';
function setup({ holdMs = 0, shine = SHINE } = {}) {
  document.documentElement.classList.add("jb-flow-shell");
  document.body.innerHTML = `<div data-timeline-row-id="t:work-summary:1">
    <button aria-expanded="true"><span ${shine}>Running 3 commands</span></button>
    <div data-timeline-row-list="bundle">
      <div data-timeline-row-id="past"><span class="opacity-40">Ran command</span></div>
      <div data-timeline-row-id="thought"><span class="opacity-40">Thought 5s</span></div>
      <div data-timeline-row-id="error"><span class="opacity-40">Ran command <span>error</span></span></div>
      <div data-timeline-row-id="live"><button aria-expanded="false"><span ${shine}>Running tests</span></button></div>
    </div></div><div data-timeline-row-id="message">User message</div>`;
  controller = new AbortController();
  mountTimelineActivity({ signal: controller.signal, holdMs });
  return document.querySelector<HTMLElement>('[data-timeline-row-id="t:work-summary:1"]')!;
}
const row = (group: HTMLElement, id: string) => group.querySelector<HTMLElement>(`[data-timeline-row-id="${id}"]`)!;
const folded = (group: HTMLElement) => Array.from(group.querySelectorAll("[data-jb-flow-trace-past]")).map(r => r.getAttribute("data-timeline-row-id"));
/** The live step finishes the way bb shows it: the shimmer goes and the step dims. */
function finish(step: HTMLElement) {
  const label = step.querySelector("span")!;
  label.removeAttribute("data-motion");
  label.className = "opacity-40";
}

it("condenses earlier steps, keeps live work and failures visible, and toggles without moving native nodes", () => {
  const group = setup();
  const past = row(group, "past");
  const parent = past.parentElement;
  expect(group.dataset.jbFlowTrace).toBe("compact");
  expect(folded(group)).toEqual(["past", "thought"]);
  const toggle = group.querySelector<HTMLButtonElement>('[data-jb-flow-trace-toggle]')!;
  expect(toggle.textContent).toBe("Show trace · 2 earlier steps");
  toggle.click();
  expect(group.dataset.jbFlowTrace).toBe("expanded");
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  expect(past.parentElement).toBe(parent);
  expect(document.querySelector('[data-timeline-row-id="message"]')!.attributes.length).toBe(1);
});
it("still reads the shimmer class of bb before 0.52", () => {
  const group = setup({ shine: 'class="animate-shine"' });
  expect(group.dataset.jbFlowTrace).toBe("compact");
  expect(folded(group)).toEqual(["past", "thought"]);
});
it("follows live updates and restores native UI on completion, disable and abort", async () => {
  const group = setup();
  finish(row(group, "live"));
  await tick();
  expect(group.hasAttribute("data-jb-flow-trace")).toBe(false);
  expect(folded(group)).toEqual([]);
  const label = row(group, "live").querySelector("span")!;
  label.className = "bb-motion-shine";
  label.dataset.motion = "shine";
  await tick();
  expect(group.dataset.jbFlowTrace).toBe("compact");
  document.documentElement.classList.remove("jb-flow-shell");
  await tick();
  expect(group.querySelector('[data-jb-flow-trace-toggle]')).toBeNull();
  document.documentElement.classList.add("jb-flow-shell");
  await tick();
  controller.abort();
  expect(group.hasAttribute("data-jb-flow-trace")).toBe(false);
  expect(group.querySelector('[data-jb-flow-trace-toggle]')).toBeNull();
});
it("holds through the gap between two steps, then lets go once the work stops", async () => {
  const group = setup({ holdMs: 150 });
  finish(row(group, "live"));
  await tick();
  // Nothing shimmers, but the group doesn't jump: earlier steps stay folded, the one that just finished stays in view.
  expect(group.dataset.jbFlowTrace).toBe("compact");
  expect(folded(group)).toEqual(["past", "thought"]);
  const next = document.createElement("div");
  next.setAttribute("data-timeline-row-id", "next");
  next.innerHTML = `<span ${SHINE}>Running build</span>`;
  group.querySelector("[data-timeline-row-list]")!.append(next);
  await tick();
  expect(folded(group)).toEqual(["past", "thought", "live"]);
  finish(next);
  await tick();
  expect(group.dataset.jbFlowTrace).toBe("compact");
  // No more work: the hold ends on its own, without another change on the page.
  await tick(200);
  expect(group.hasAttribute("data-jb-flow-trace")).toBe(false);
  expect(folded(group)).toEqual([]);
  expect(group.querySelector('[data-jb-flow-trace-toggle]')).toBeNull();
});
it("leaves explicitly opened output and unfamiliar structures alone", () => {
  const group = setup();
  controller.abort();
  row(group, "past").innerHTML = '<button aria-expanded="true" class="opacity-40">Ran command</button>';
  controller = new AbortController();
  mountTimelineActivity({ signal: controller.signal });
  expect(row(group, "past").hasAttribute('data-jb-flow-trace-past')).toBe(false);
});
