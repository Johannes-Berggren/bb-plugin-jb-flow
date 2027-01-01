import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import type { FlowState } from "./rpc-contract";
import { recordEvent, type Running } from "./activity";
import { CATCH_UP_EVENT } from "./catch-up-model";
import { eventStrip } from "./dashboard";

const now = Date.now();
const thread = (id: string, props: Partial<PluginSidebarThread> = {}) => ({
  id, displayTitle: id, projectId: "p", status: "idle", runtimeStatus: "idle", sectionId: null,
  latestAttentionAt: now - 3600_000, updatedAt: now - 3600_000, parentThreadId: null,
  isUnread: false, queuedWork: "none", ...props,
}) as PluginSidebarThread;
const run = { since: now - 150_000, lastEventAt: now - 2000,
  samples: [{ at: Math.floor(now / 5000) * 5000 - 10_000, count: 3 }] };

async function mount(threads: PluginSidebarThread[], flow: Partial<FlowState> = {}, offline = false, settings: Record<string, boolean> = {}) {
  const app = await loadPluginApp(() => import("./app"));
  const panel = app.navPanels.find((p) => p.id === "dashboard")!;
  const state = {
    awaiting: {}, promised: {}, waitingOthers: {}, readyToGo: {}, threadPrs: {}, running: {},
    watching: {}, snoozedSectionId: "sleep", snoozes: {}, focused: {}, due: {}, ...flow,
  };
  let unavailable = false;
  const slot = renderSlot(panel as never, { subPath: "" } as never, {
    sidebarThreads: {
      status: "ready", threads, sections: [],
      projects: [{ id: "p", name: "web-app", href: "/p", settingsHref: "/p/settings", isPersonal: false }],
    },
    rpc: {
      state_get: () => {
        if (unavailable) throw new Error("Unavailable");
        return structuredClone(state);
      },
      workspaces_get: () => ({ workspaces: [{ id: "api", name: "API", projectIds: ["api"], sectionIds: [] }], threadWorkspaces: {} }),
    } as never,
    realtimeConnectionState: offline ? "reconnecting" : "connected",
    settings,
  });
  return { slot, state, fail: (value: boolean) => { unavailable = value; } };
}

afterEach(cleanup);

describe("Dashboard", () => {
  it("counts a read question under a filed parent once, opens the child and keeps the filter", async () => {
    const { slot } = await mount([
      thread("parent", { sectionId: "priority" }), thread("Reply format", { parentThreadId: "parent" }),
      thread("Job failed", { queuedWork: "failed" }), thread("Build", { status: "active", projectId: "api" }),
      thread("hidden", { isHidden: true }), thread("gone", { isArchived: true }),
      thread("asleep", { sectionId: "sleep" }), thread("also asleep", { parentThreadId: "asleep" }),
    ], { awaiting: { "Reply format": now - 3600_000 }, running: { Build: run } });
    await slot.findByText("2 threads need attention");
    expect(slot.container.textContent).toContain("4 threads");
    expect(slot.container.querySelectorAll('[data-lit="true"]')).toHaveLength(1);
    fireEvent.click(slot.getByRole("button", { name: "Needs you, 1" }));
    expect(slot.queryByText("Job failed")).toBeNull();
    fireEvent.click(slot.getByText("Reply format"));
    expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({ method: "toThread", threadId: "Reply format", options: { split: true } });
    fireEvent.click(slot.getByText("Show all"));
    fireEvent.click(slot.getByRole("button", { name: "Stuck, 1" }));
    expect(slot.getByText("Queued reply failed")).toBeTruthy();
    fireEvent.change(slot.getByLabelText("Dashboard workspace"), { target: { value: "api" } });
    await slot.findByText("All clear");
    expect(slot.getByText("Build")).toBeTruthy();
    expect(slot.queryByText("Job failed")).toBeNull();
  });

  it("offers Catch up on what needs attention, while the board shows the workspace the deck goes through", async () => {
    const opened = vi.fn();
    window.addEventListener(CATCH_UP_EVENT, opened);
    try {
      const threads = [thread("Job failed", { queuedWork: "failed" }), thread("Build failed", { queuedWork: "failed", projectId: "api" })];
      const { slot } = await mount(threads, {}, false, { catchUp: true });
      await slot.findByText("2 threads need attention");
      fireEvent.click(slot.getByRole("button", { name: "Catch up" }));
      expect(opened).toHaveBeenCalledTimes(1);
      // The deck deals the selected workspace; a board on another one would promise other cards.
      fireEvent.change(slot.getByRole("combobox", { name: "Dashboard workspace" }), { target: { value: "api" } });
      await slot.findByText("1 thread needs attention");
      expect(slot.queryByRole("button", { name: "Catch up" })).toBeNull();
      slot.lifecycle.unmount();
      const off = await mount(threads);
      await off.slot.findByText("2 threads need attention");
      expect(off.slot.queryByRole("button", { name: "Catch up" })).toBeNull();
    } finally {
      window.removeEventListener(CATCH_UP_EVENT, opened);
    }
  });

  it("freezes a snapshot, resumes on current data and warns on silent runs", async () => {
    const { slot, state } = await mount([thread("Build", { status: "active" })], { running: { Build: run } });
    await slot.findByText("All clear");
    fireEvent.click(slot.getByRole("button", { name: "Pause" }));
    state.running = { Build: { since: now - 2000_000, lastEventAt: now - 1800_000 } };
    await act(async () => { await slot.behavior.emitRealtime("jb-flow-changed", null); });
    await waitFor(() => expect(slot.inspection.rpcCalls.filter((call) => call.method === "state_get").length).toBeGreaterThan(1));
    expect(slot.getByRole("status").textContent).toBe("Paused");
    fireEvent.click(slot.getByRole("button", { name: "Resume" }));
    await slot.findByText("Check quiet runs");
    expect(slot.getByRole("button", { name: "Stuck, 0" })).toBeTruthy();
    expect(slot.container.querySelectorAll('[data-lit="true"]')).toHaveLength(0);
  });

  it("distinguishes empty, uncertain and disconnected from healthy", async () => {
    const empty = await mount([]);
    await empty.slot.findByText("No visible threads");
    empty.slot.unmount();
    const unknown = await mount([thread("Review")]);
    await unknown.slot.findByText("Open threads to review");
    unknown.slot.unmount();
    const offline = await mount([thread("Running", { status: "active" })], {}, true);
    await offline.slot.findByText("Connection interrupted");
    expect(offline.slot.queryByText("All clear")).toBeNull();
  });

  it("retains the last frame on sync failure and requires a good read before showing All clear", async () => {
    const { slot, fail } = await mount([thread("Build", { status: "active" })], { running: { Build: run } });
    await slot.findByText("All clear");
    fail(true);
    await act(async () => { await slot.behavior.emitRealtime("jb-flow-changed", null); });
    await slot.findByText("Couldn’t refresh status");
    expect(slot.queryByText("All clear")).toBeNull();
    expect(slot.getByText("Build")).toBeTruthy();
    fail(false);
    fireEvent.click(slot.getByRole("button", { name: "Retry" }));
    await slot.findByText("All clear");
  });

  it("keeps at most 36 observed intervals, sums bursts and leaves gaps dark", () => {
    const active: Running = { since: 0, lastEventAt: 0 };
    for (let i = 0; i < 100; i++) recordEvent(active, i * 5000);
    recordEvent(active, 495001);
    expect(active.samples).toHaveLength(36);
    expect(eventStrip(active, 495001).at(-1)).toBe(2);
    expect(eventStrip(active, 675000).every((n) => n === 0)).toBe(true);
    recordEvent(active, 1);
    expect(active.samples).toEqual([{ at: 0, count: 1 }]);
  });
});
