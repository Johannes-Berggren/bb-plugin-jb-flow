import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import { saveSidebarView } from "./sidebar-view";
import type { FlowState } from "./server";

vi.mock("sonner", async (importOriginal) => ({ ...(await importOriginal<typeof import("sonner")>()), toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }) }));
const { toast } = await import("sonner");

const NOW = Date.now();
const HOUR = 3_600_000;

const baseState: FlowState = {
  projectShortNames: {},
  stripProjectPrefixes: [],
  awaiting: {},
  promised: {},
  waitingOthers: {},
  readyToGo: {},
  sectionOrder: [],
  machines: { hosts: [], threadHosts: {}, environmentHosts: {}, localHostId: null },
  laneSections: {},
  sectionProjects: {},
  threadPrs: {},
  running: {},
  watching: {},
  snoozedSectionId: null,
  snoozes: {},
  tags: {},
  focused: {},
  due: {},
};

// Newest first in the list: a, b, c, d.
function thread(id: string, index: number, overrides: Partial<PluginSidebarThread> = {}): PluginSidebarThread {
  return {
    id,
    title: `Thread ${id}`,
    displayTitle: `Thread ${id}`,
    titleFallback: null,
    projectId: "p1",
    parentThreadId: null,
    lifecycleOwnerThreadId: null,
    parentNotifications: "auto",
    sourceThreadId: null,
    sectionId: null,
    originKind: null,
    originPluginId: null,
    providerId: "codex",
    status: "idle",
    runtimeStatus: "idle",
    queuedWork: "none",
    hasPendingInteraction: false,
    activity: { workflows: 0, backgroundAgents: 0, backgroundCommands: 0, planMode: 0, goals: 0 },
    indicator: "none",
    indicatorLabel: null,
    isUnread: false,
    isPinned: false,
    pinnedAt: null,
    pinSortKey: null,
    isArchived: false,
    archivedAt: null,
    href: `/projects/p1/threads/${id}`,
    isHidden: false,
    environment: null,
    host: null,
    createdAt: NOW - 96 * HOUR,
    updatedAt: NOW - (index + 1) * 60_000,
    lastReadAt: null,
    latestAttentionAt: NOW - (index + 1) * 60_000,
    ...overrides,
  };
}

const projects = [
  { id: "p1", name: "web-app", isPersonal: false, href: "/projects/p1", settingsHref: "/projects/p1/settings" },
  { id: "p2", name: "billing-api", isPersonal: false, href: "/projects/p2", settingsHref: "/projects/p2/settings" },
];
const sections = [{ id: "sec-priority", name: "Priority", createdAt: 0, updatedAt: 0 }];

async function mount(threads: PluginSidebarThread[], state: Partial<FlowState> = {}, settings: Record<string, unknown> = {}) {
  const app = await loadPluginApp(() => import("./app"));
  const list = app.threadLists.find((item) => item.id === "triage")!;
  const flow = { ...baseState, ...state };
  const tagsSet = vi.fn((input: { threadId: string; tags: string[] }) => ({ tags: input.tags }));
  const slot = renderSlot(
    list,
    { activeThreadId: null, onNavigate: () => {} },
    {
      settings: { nowQueue: false, ...settings },
      rpc: {
        state_get: () => flow,
        workspaces_get: () => ({ workspaces: [], threadWorkspaces: {} }),
        tags_set: tagsSet,
      } as never,
      sidebarThreads: { status: "ready", threads, projects, sections: sections as never },
      sdk: {
        threads: {
          archive: (async () => ({})) as never,
          unarchive: (async () => ({})) as never,
          update: (async () => ({})) as never,
          markRead: (async () => ({})) as never,
          markUnread: (async () => ({})) as never,
        },
      },
    },
  );
  return Object.assign(slot, { tagsSet });
}

const rows = (root: HTMLElement) => [...root.querySelectorAll<HTMLElement>("[data-jb-flow-row]")];
const row = (root: HTMLElement, id: string) => root.querySelector<HTMLElement>(`[data-jb-flow-row="${id}"]`)!;
const selectedIds = (root: HTMLElement) => rows(root).filter((element) => element.dataset.jfSelected === "true").map((element) => element.dataset.jbFlowRow);
const calls = (slot: Awaited<ReturnType<typeof mount>>, method: string) =>
  slot.sdkCalls.filter((call) => call.method === method).map((call) => call.args[0] as { threadId: string; sectionId?: string | null });

const four = () => ["a", "b", "c", "d"].map((id, index) => thread(id, index));

describe("selecting several rows", () => {
  beforeEach(() => {
    vi.mocked(toast).mockClear();
    vi.mocked(toast.error).mockClear();
  });
  afterEach(() => {
    cleanup();
    localStorage.clear();
  });

  it("⌘-click toggles a row, Shift-click selects a range, and a plain click opens and clears", async () => {
    const slot = await mount(four());
    await waitFor(() => expect(rows(slot.container).map((element) => element.dataset.jbFlowRow)).toEqual(["a", "b", "c", "d"]));
    fireEvent.click(row(slot.container, "a"), { metaKey: true });
    expect(selectedIds(slot.container)).toEqual(["a"]);
    expect(slot.getByRole("toolbar", { name: "Selected threads" }).textContent).toContain("1 selected");
    fireEvent.click(row(slot.container, "c"), { shiftKey: true });
    expect(selectedIds(slot.container)).toEqual(["a", "b", "c"]);
    fireEvent.click(row(slot.container, "b"), { ctrlKey: true });
    expect(selectedIds(slot.container)).toEqual(["a", "c"]);
    // Nothing opened yet.
    expect(slot.inspection.navigateCalls).toEqual([]);
    fireEvent.click(row(slot.container, "d"));
    expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({ method: "toThread", threadId: "d" });
    expect(selectedIds(slot.container)).toEqual([]);
    expect(slot.queryByRole("toolbar", { name: "Selected threads" })).toBeNull();
  });

  it("x and Shift+J select from the keyboard; e archives them all, with Undo, and leaves pinned ones", async () => {
    const threads = four();
    threads[1] = thread("b", 1, { isPinned: true, pinnedAt: NOW });
    const slot = await mount(threads);
    await waitFor(() => expect(row(slot.container, "c")).toBeTruthy());
    const c = row(slot.container, "c");
    c.focus();
    fireEvent.keyDown(c, { key: "x" });
    fireEvent.keyDown(c, { key: "J", shiftKey: true });
    expect(selectedIds(slot.container).sort()).toEqual(["c", "d"]);
    expect(document.activeElement).toBe(row(slot.container, "d"));
    fireEvent.click(row(slot.container, "b"), { metaKey: true });
    fireEvent.keyDown(row(slot.container, "d"), { key: "e" });
    await waitFor(() => expect(calls(slot, "threads.archive").map((call) => call.threadId).sort()).toEqual(["c", "d"]));
    await waitFor(() => expect(toast).toHaveBeenCalledWith("Archived 2 threads. Kept 1 pinned.", expect.anything()));
    expect(selectedIds(slot.container)).toEqual([]);
    const undo = (vi.mocked(toast).mock.calls.at(-1)![1] as { action: { onClick: () => void } }).action;
    act(() => undo.onClick());
    await waitFor(() => expect(calls(slot, "threads.unarchive").map((call) => call.threadId).sort()).toEqual(["c", "d"]));
  });

  it("applies bulk actions in flat sort order when a parent and child are separated", async () => {
    saveSidebarView(null, { group: "flat", sort: "created" });
    const slot = await mount([
      thread("parent", 2, { createdAt: NOW - 3 * HOUR }),
      thread("other", 1, { createdAt: NOW - 4 * HOUR }),
      thread("child", 0, { parentThreadId: "parent", createdAt: NOW - 5 * HOUR }),
    ]);
    fireEvent.click(row(slot.container, "parent"), { metaKey: true });
    fireEvent.click(row(slot.container, "child"), { shiftKey: true });
    expect(selectedIds(slot.container)).toEqual(["parent", "other", "child"]);
    fireEvent.keyDown(row(slot.container, "child"), { key: "1" });
    await waitFor(() => expect(calls(slot, "threads.update").map((call) => call.threadId)).toEqual(["parent", "other", "child"]));
  });

  it("a lane key moves the selection, the bar marks it read, and Esc clears it", async () => {
    const threads = four().map((item) => ({ ...item, isUnread: item.id === "a" }));
    const slot = await mount(threads);
    await waitFor(() => expect(row(slot.container, "a")).toBeTruthy());
    fireEvent.click(row(slot.container, "a"), { metaKey: true });
    fireEvent.click(row(slot.container, "b"), { metaKey: true });
    const bar = slot.getByRole("toolbar", { name: "Selected threads" });
    fireEvent.click(within(bar).getByRole("button", { name: "Mark as read" }));
    await waitFor(() => expect(calls(slot, "threads.markRead").map((call) => call.threadId).sort()).toEqual(["a", "b"]));
    expect(toast).toHaveBeenCalledWith("Marked 2 threads read.");

    fireEvent.click(row(slot.container, "c"), { metaKey: true });
    fireEvent.click(row(slot.container, "d"), { metaKey: true });
    // Priority is lane 1.
    fireEvent.keyDown(row(slot.container, "d"), { key: "1" });
    await waitFor(() => expect(calls(slot, "threads.update")).toEqual(expect.arrayContaining([{ threadId: "c", sectionId: "sec-priority" }, { threadId: "d", sectionId: "sec-priority" }])));

    fireEvent.click(row(slot.container, "a"), { metaKey: true });
    expect(selectedIds(slot.container).length).toBeGreaterThan(0);
    fireEvent.keyDown(row(slot.container, "a"), { key: "Escape" });
    expect(selectedIds(slot.container)).toEqual([]);
  });

  it("tags add to what each thread has, and say which ones failed", async () => {
    const slot = await mount(four(), { tags: { a: ["infra"] } });
    await waitFor(() => expect(row(slot.container, "a")).toBeTruthy());
    fireEvent.click(row(slot.container, "a"), { metaKey: true });
    fireEvent.click(row(slot.container, "b"), { metaKey: true });
    fireEvent.click(within(slot.getByRole("toolbar", { name: "Selected threads" })).getByRole("button", { name: "Tag" }));
    const dialog = await slot.findByRole("dialog", { name: "Tag 2 threads" });
    fireEvent.change(within(dialog).getByRole("textbox", { name: "New tag" }), { target: { value: "urgent" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Add" }));
    await waitFor(() =>
      expect(slot.tagsSet.mock.calls.map(([input]) => input)).toEqual(
        expect.arrayContaining([
          { threadId: "a", tags: ["infra", "urgent"] },
          { threadId: "b", tags: ["urgent"] },
        ]),
      ),
    );
    await waitFor(() => expect(slot.queryByRole("dialog")).toBeNull());
    expect(selectedIds(slot.container)).toEqual([]);
  });

  it("a selected row's menu acts on the selection; Select in a row's menu starts one", async () => {
    const slot = await mount(four());
    await waitFor(() => expect(row(slot.container, "a")).toBeTruthy());
    fireEvent.contextMenu(row(slot.container, "a"));
    fireEvent.click(await slot.findByRole("menuitem", { name: /^Select/ }));
    expect(selectedIds(slot.container)).toEqual(["a"]);
    // Selecting mode: a tap selects instead of opening.
    fireEvent.click(row(slot.container, "c"));
    expect(selectedIds(slot.container)).toEqual(["a", "c"]);
    expect(slot.inspection.navigateCalls).toEqual([]);
    fireEvent.contextMenu(row(slot.container, "c"));
    const menu = await slot.findByRole("menu");
    expect(within(menu).getByText("2 selected")).toBeTruthy();
    fireEvent.click(within(menu).getByRole("menuitem", { name: /Archive/ }));
    await waitFor(() => expect(calls(slot, "threads.archive").map((call) => call.threadId).sort()).toEqual(["a", "c"]));
  });
});

describe("the detail line setting", () => {
  const details = (root: HTMLElement, id: string) => row(root, id).querySelector<HTMLElement>("[data-jb-flow-details]");
  const pr = { repo: "acme/web-app", number: 42, title: "Fix login", url: "https://github.com/acme/web-app/pull/42", state: "open", attention: "checks_failed" };

  it("is off by default: rows stay compact, with the PR number on the right", async () => {
    const slot = await mount([thread("a", 0)], { tags: { a: ["billing"] }, threadPrs: { a: [pr] } as never });
    await waitFor(() => expect(row(slot.container, "a")).toBeTruthy());
    await waitFor(() => expect(within(row(slot.container, "a")).getByText("#42")).toBeTruthy());
    expect(details(slot.container, "a")).toBeNull();
    expect(row(slot.container, "a").textContent).not.toContain("#billing");
  });

  it("adds last activity, the PR with its state and tags; the project only when the list mixes projects", async () => {
    const slot = await mount([thread("a", 0)], { tags: { a: ["billing"] }, threadPrs: { a: [{ ...pr, attention: "checks_pending" }] } as never }, { rowDetails: true });
    await waitFor(() => expect(details(slot.container, "a")).toBeTruthy());
    await waitFor(() => expect(details(slot.container, "a")?.textContent).toBe("1m ago · #42 checks pending · #billing"));
    cleanup();

    const mixed = await mount([thread("a", 0), thread("b", 1, { projectId: "p2" })], {}, { rowDetails: true });
    await waitFor(() => expect(details(mixed.container, "b")).toBeTruthy());
    await waitFor(() => expect(details(mixed.container, "a")?.textContent).toBe("web-app · 1m ago"));
    await waitFor(() => expect(details(mixed.container, "b")?.textContent).toBe("billing-api · 2m ago"));
  });

  it("leads with the reason, and doesn't repeat what the reason says about the PR", async () => {
    const slot = await mount(
      [thread("a", 0, { isUnread: true, hasPendingInteraction: true }), thread("b", 1, { updatedAt: NOW - 3 * HOUR, latestAttentionAt: NOW - 3 * HOUR })],
      { threadPrs: { b: [pr] } as never },
      { rowDetails: true },
    );
    await waitFor(() => expect(details(slot.container, "a")).toBeTruthy());
    await waitFor(() => expect(details(slot.container, "a")?.textContent).toBe("Waiting for your answer · 1m ago"));
    await waitFor(() => expect(details(slot.container, "b")?.textContent).toBe("Checks failed · 3h ago · #42"));
  });
});
