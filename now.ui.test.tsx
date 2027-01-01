import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { useComposer } from "@get-bb/plugin-sdk/app";
import { NextInNowBanner, notifyReplyChoiceSent } from "./next-in-now";
import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import type { FlowState } from "./server";
import { saveSidebarView } from "./sidebar-view";
import { selectWorkspace, setWorkspacesEnabled } from "./workspace-client";
import { CATCH_UP_EVENT } from "./catch-up-model";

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

function thread(id: string, overrides: Partial<PluginSidebarThread> = {}): PluginSidebarThread {
  return {
    id,
    title: id,
    displayTitle: id,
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
    updatedAt: NOW - HOUR,
    lastReadAt: null,
    latestAttentionAt: NOW - HOUR,
    ...overrides,
  };
}

const projects = [{ id: "p1", name: "web-app", isPersonal: false, href: "/projects/p1", settingsHref: "/projects/p1/settings" }];

async function mount(options: {
  threads: PluginSidebarThread[];
  state?: Partial<FlowState>;
  settings?: Record<string, unknown>;
  activeThreadId?: string | null;
  focusSet?: (input: { threadId: string; focused: boolean }) => unknown;
  dueSet?: (input: { threadId: string; at: number | null; reason: string | null }) => unknown;
  stateGet?: () => unknown;
  rpc?: Record<string, (input: never) => unknown>;
}) {
  const app = await loadPluginApp(() => import("./app"));
  const list = app.threadLists.find((item) => item.id === "triage")!;
  const state = { ...baseState, ...options.state };
  return renderSlot(
    list,
    { activeThreadId: options.activeThreadId ?? null, onNavigate: () => {} },
    {
      settings: { nowQueue: true, focusLimit: 7, ...options.settings },
      rpc: {
        state_get: options.stateGet ?? (() => state),
        workspaces_get: () => ({ workspaces: [], threadWorkspaces: {} }),
        focus_set: options.focusSet ?? ((input: { focused: boolean }) => ({ focused: input.focused })),
        due_set: options.dueSet ?? (() => ({ ok: true })),
        ...options.rpc,
      } as never,
      sidebarThreads: { status: "ready", threads: options.threads, projects, sections: [] },
    },
  );
}

const heading = (root: HTMLElement, title: string) =>
  within(root)
    .queryAllByRole("button")
    .find((button) => button.getAttribute("aria-expanded") !== null && button.textContent?.startsWith(title));

const rowsUnder = (root: HTMLElement, title: string) => {
  const section = heading(root, title)?.closest("section");
  return section ? [...section.querySelectorAll("[data-jb-flow-row]")].map((row) => row.getAttribute("data-jb-flow-row")) : null;
};

/** Flow state loads after the mount: wait for this test's stars before pressing keys. */
const stars = (root: HTMLElement) => root.querySelectorAll('[aria-label="In Focus"]').length;

describe("Now and Focus", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it("before state loads, it shows Now loading, never Needs me", async () => {
    let loaded = (_state: FlowState) => {};
    const slot = await mount({ threads: [thread("a")], stateGet: () => new Promise((resolve) => (loaded = resolve)) });
    await waitFor(() => expect(heading(slot.container, "Now")).toBeDefined());
    expect(heading(slot.container, "Needs me")).toBeUndefined();
    expect(slot.container.textContent).toContain("Loading…");
    expect(slot.container.textContent).not.toContain("You’re all caught up.");
    loaded(baseState);
    await waitFor(() => expect(slot.container.textContent).toContain("You’re all caught up."));
  });

  it.each([true, false])("marks blockers without a Waiting lane, with Now %s", async (nowQueue) => {
    const slot = await mount({
      threads: [thread("login"), thread("rollout"), thread("pinned", { isPinned: true, pinnedAt: NOW })],
      state: {
        awaiting: { login: NOW, pinned: NOW },
        blockers: { login: "signIn", rollout: "release", pinned: "you" },
        waitingOthers: { rollout: NOW },
      },
      settings: { nowQueue, rowDetails: !nowQueue },
    });
    const row = (id: string) => slot.container.querySelector('[data-jb-flow-row="' + id + '"]')!;
    await waitFor(() => expect(rowsUnder(slot.container, nowQueue ? "Now" : "Needs me")).toEqual(["login"]));
    expect(row("login").querySelector('[data-jf-status=needs]')?.getAttribute("aria-label")).toBe("Sign in to continue");
    expect(row("login").querySelector(".jf-row-reason-urgent")?.textContent).toBe("Sign in to continue");
    expect(row("rollout").querySelector("[data-jf-glyph=rocket]")).not.toBeNull();
    expect(row("rollout").querySelector("[data-jb-flow-reason]")?.textContent).toBe("Waiting for release");
    expect(rowsUnder(slot.container, "Pinned")).toEqual(["pinned"]);
    expect(row("pinned").querySelector("[data-jb-flow-reason]")?.textContent).toBe("Blocked on you");
  });

  it("reading a thread doesn't reset Stalled or Done", async () => {
    const justRead = { updatedAt: NOW, lastReadAt: NOW, latestAttentionAt: NOW - 3 * HOUR };
    const mergedPr: FlowState["threadPrs"][string][number] = {
      repo: "acme/web-app",
      number: 1,
      title: "Merged",
      url: "https://github.com/acme/web-app/pull/1",
      state: "merged",
      attention: "merged",
      base: "main",
      head: "feature",
      stackedOn: null,
      checkedAt: NOW,
    };
    const slot = await mount({
      threads: [thread("promised", justRead), thread("finished", justRead), thread("fresh", { latestAttentionAt: NOW - 60_000, updatedAt: NOW })],
      state: { replies: { finished: { hash: "ok", at: NOW, complete: true } }, promised: { promised: NOW - 3 * HOUR }, threadPrs: { finished: [mergedPr], fresh: [mergedPr] } },
      settings: { nowQueue: false },
    });
    await waitFor(() => expect(rowsUnder(slot.container, "Stuck")).toEqual(["promised"]));
    fireEvent.click(heading(slot.container, "Done")!);
    await waitFor(() => expect(rowsUnder(slot.container, "Done")).toEqual(["finished"]));
    expect(rowsUnder(slot.container, "Done")).not.toContain("fresh");
  });

  it("a finished thread without a PR goes to Done once read, but not while its branch PR is open", async () => {
    const quiet = { updatedAt: NOW - 3 * HOUR, latestAttentionAt: NOW - 3 * HOUR };
    const branch = (id: string) => ({ id, branchName: `feature/${id}` }) as unknown as PluginSidebarThread["environment"];
    const pr = (number: number, state: "open" | "merged") => ({
      number,
      title: `PR ${number}`,
      url: `https://github.com/acme/web-app/pull/${number}`,
      state,
      attention: state === "open" ? "awaiting_review" : "merged",
    });
    const slot = await mount({
      threads: [
        thread("read", quiet),
        thread("unread", { ...quiet, isUnread: true }),
        thread("open-branch", { ...quiet, environment: branch("env_open") }),
        thread("merged-branch", { ...quiet, environment: branch("env_merged") }),
      ],
      settings: { nowQueue: false },
      state: { replies: Object.fromEntries(["read", "unread", "open-branch", "merged-branch"].map((id) => [id, { hash: "ok", at: NOW, complete: true }])) },
      rpc: {
        pullRequests: () => ({
          env_open: { outcome: "available", pullRequest: pr(1, "open") },
          env_merged: { outcome: "available", pullRequest: pr(2, "merged") },
        }),
      },
    });
    await waitFor(() => expect(heading(slot.container, "Done")).toBeDefined());
    fireEvent.click(heading(slot.container, "Done")!);
    await waitFor(() => expect(rowsUnder(slot.container, "Done")).toEqual(expect.arrayContaining(["read", "merged-branch"])));
    expect(rowsUnder(slot.container, "Done")).not.toContain("unread");
    expect(rowsUnder(slot.container, "Done")).not.toContain("open-branch");
  });

  it("with the setting off, Needs me stays, and there's no Now, no star and no f key", async () => {
    const focusSet = vi.fn((input: { focused: boolean }) => ({ focused: input.focused }));
    const slot = await mount({
      threads: [thread("blocked", { hasPendingInteraction: true }), thread("flagged")],
      state: { focused: { flagged: NOW } },
      settings: { nowQueue: false },
      focusSet,
    });
    await waitFor(() => expect(rowsUnder(slot.container, "Needs me")).toEqual(["blocked"]));
    expect(heading(slot.container, "Now")).toBeUndefined();
    expect(heading(slot.container, "Moving")).toBeUndefined();
    expect(slot.container.querySelector('[aria-label="In Focus"]')).toBeNull();
    const row = slot.container.querySelector('[data-jb-flow-row="flagged"]')!;
    fireEvent.keyDown(row, { key: "f" });
    expect(focusSet).not.toHaveBeenCalled();
  });

  it("shows Now in rank order with who holds each thread, and Moving apart", async () => {
    const slot = await mount({
      threads: [
        thread("needs-input", { hasPendingInteraction: true, latestAttentionAt: NOW - HOUR }),
        thread("asked", { latestAttentionAt: NOW - 18 * HOUR }),
        thread("cold", { latestAttentionAt: NOW - 44 * HOUR }),
        thread("watched"),
        thread("lane-row"),
      ],
      state: {
        awaiting: { asked: NOW - 18 * HOUR },
        watching: { watched: { kind: "ci", label: "CI on #1" } },
        focused: { asked: NOW, cold: NOW, watched: NOW },
      },
    });
    await waitFor(() => expect(rowsUnder(slot.container, "Now")).toEqual(["asked", "needs-input"]));
    const text = (id: string) => slot.container.querySelector(`[data-jb-flow-row="${id}"]`)?.textContent ?? "";
    const star = slot.container.querySelector('[data-jb-flow-row="asked"] [aria-label="In Focus"]');
    expect(star).not.toBeNull();
    // The star sits at the end of the row, so every title starts on the same edge.
    const copy = slot.container.querySelector('[data-jb-flow-row="asked"] .jf-row-copy')!;
    expect(copy.compareDocumentPosition(star!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(slot.container.querySelector('[data-jb-flow-row="needs-input"] [aria-label="In Focus"]')).toBeNull();
    expect(text("asked")).toContain("Waiting for your answer");
    expect(text("needs-input")).toContain("Waiting for your answer");
    // Both focused threads remain discoverable under Moving.
    expect(heading(slot.container, "Moving")?.closest("section")?.textContent).toContain("2");
    expect(slot.container.querySelector('[data-jb-flow-row="watched"]')).toBeNull();
    fireEvent.click(heading(slot.container, "Moving")!);
    await waitFor(() => expect(text("watched")).toContain("CI watch"));
    expect(text("cold")).toContain("no next step · 44h");
    // A row is in one group only, and everything else keeps its lane.
    expect(slot.container.querySelectorAll('[data-jb-flow-row="asked"]').length).toBe(1);
    expect(slot.container.querySelector('[data-jb-flow-row="lane-row"]')).not.toBeNull();
    expect(rowsUnder(slot.container, "Now")).not.toContain("lane-row");
  });

  it("a thread the conductor briefed says what's needed instead of who holds it", async () => {
    const slot = await mount({
      threads: [thread("asked", { latestAttentionAt: NOW - 18 * HOUR })],
      state: { awaiting: { asked: NOW - 18 * HOUR }, focused: { asked: NOW } },
      settings: { conductor: true },
      rpc: {
        conductor_briefs: () => ({
          briefs: [
            {
              workspaceId: "ws",
              threadId: "asked",
              at: NOW,
              item: { threadId: "asked", kind: "decision", headline: "Pick a chart library", summary: "Two fit.", recommendation: "Option 2" },
            },
          ],
        }),
      },
    });
    const reason = (id: string) => slot.container.querySelector<HTMLElement>(`[data-jb-flow-row="${id}"] [data-jb-flow-reason]`);
    await waitFor(() => expect(reason("asked")?.textContent).toBe("Pick a chart library"));
    expect(reason("asked")?.title).toBe("Pick a chart library\n→ Option 2\nyou · 18h");
  });

  it("keeps the active filter visible when collapsed and clears it from the toolbar", async () => {
    const slot = await mount({ threads: [thread("waiting", { hasPendingInteraction: true }), thread("other")] });
    const toggle = await slot.findByRole("button", { name: "Filters" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(toggle);
    fireEvent.click(slot.getByRole("button", { name: /Needs me.*1/ }));
    fireEvent.click(toggle);
    expect(toggle.textContent).toContain("Needs me");
    expect(slot.queryByRole("button", { name: /Needs me.*1/ })).toBeNull();
    fireEvent.click(slot.getByRole("button", { name: "Clear filters" }));
    expect(toggle.textContent).toBe("Filters");
  });

  it("keeps a read ask in Now and suppresses the ask when a reply is queued", async () => {
    const slot = await mount({
      threads: [thread("asked", { isUnread: false }), thread("answered", { queuedWork: "waiting" })],
      state: { awaiting: { asked: NOW, answered: NOW } },
    });
    const reason = (id: string) => slot.container.querySelector(`[data-jb-flow-row="${id}"] [data-jb-flow-reason]`);
    await waitFor(() => expect(reason("asked")?.textContent).toBe("Waiting for your answer"));
    expect(rowsUnder(slot.container, "Now")).toContain("asked");
    expect(reason("answered")).toBeNull();
  });

  it("names failing checks in an ordinary lane and keeps the PR shortcut", async () => {
    const slot = await mount({
      threads: [thread("review", { isUnread: false })],
      state: { threadPrs: { review: [{ number: 15, repo: "acme/app", state: "open", attention: "checks_failed", title: "Update tests",
        url: "https://example.test/pr/15", base: "main", head: "tests", stackedOn: null, checkedAt: NOW }] } },
    });
    const row = () => slot.container.querySelector<HTMLElement>('[data-jb-flow-row="review"]');
    await waitFor(() => expect(row()?.querySelector("[data-jb-flow-reason]")?.textContent).toBe("Checks failed"));
    expect(within(row()!).getByRole("button", { name: "#15" })).toBeDefined();
  });

  it("a focused ask you've read stays in Now", async () => {
    const slot = await mount({
      threads: [thread("read", { isUnread: false, lastReadAt: NOW, updatedAt: NOW, latestAttentionAt: NOW - 18 * HOUR })],
      state: { awaiting: { read: NOW - 18 * HOUR }, focused: { read: NOW } },
    });
    await waitFor(() => expect(rowsUnder(slot.container, "Now")).toEqual(["read"]));
  });

  it("says you're caught up when Now is empty", async () => {
    const slot = await mount({ threads: [] });
    await waitFor(() => expect(slot.container.textContent).toContain("You’re all caught up."));
  });

  it("f adds a thread to Focus and takes it out again", async () => {
    const focusSet = vi.fn((input: { focused: boolean }) => ({ focused: input.focused }));
    const slot = await mount({ threads: [thread("a"), thread("b")], state: { focused: { b: NOW } }, focusSet });
    await waitFor(() => expect(heading(slot.container, "Moving")).toBeDefined());
    fireEvent.click(heading(slot.container, "Moving")!);
    await waitFor(() => expect(stars(slot.container)).toBe(1));
    fireEvent.keyDown(slot.container.querySelector('[data-jb-flow-row="a"]')!, { key: "f" });
    await waitFor(() => expect(focusSet).toHaveBeenCalledWith(expect.objectContaining({ threadId: "a", focused: true })));
    await waitFor(() => expect(slot.container.querySelector('[data-jb-flow-row="b"]')).not.toBeNull());
    fireEvent.keyDown(slot.container.querySelector('[data-jb-flow-row="b"]')!, { key: "f" });
    await waitFor(() => expect(focusSet).toHaveBeenCalledWith(expect.objectContaining({ threadId: "b", focused: false })));
  });

  it("past the limit it asks: drop one to make room, or keep them all", async () => {
    const focusSet = vi.fn((input: { focused: boolean }) => ({ focused: input.focused }));
    const slot = await mount({
      threads: [thread("one"), thread("two"), thread("new")],
      state: { focused: { one: NOW, two: NOW } },
      settings: { focusLimit: 2 },
      focusSet,
    });
    await waitFor(() => expect(heading(slot.container, "Moving")?.closest("section")?.textContent).toContain("2"));
    fireEvent.keyDown(slot.container.querySelector('[data-jb-flow-row="new"]')!, { key: "f" });
    const dialog = await within(document.body).findByRole("dialog");
    expect(dialog.textContent).toContain("Focus is full");
    expect(focusSet).not.toHaveBeenCalled();

    fireEvent.click(within(dialog).getAllByRole("button", { name: "Drop" })[0]!);
    await waitFor(() => expect(focusSet).toHaveBeenCalledWith(expect.objectContaining({ threadId: "new", focused: true })));
    expect(focusSet).toHaveBeenCalledWith(expect.objectContaining({ threadId: "one", focused: false }));
    await waitFor(() => expect(within(document.body).queryByRole("dialog")).toBeNull());
  });

  it("Keep all goes past the limit without dropping anything", async () => {
    const focusSet = vi.fn((input: { focused: boolean }) => ({ focused: input.focused }));
    const slot = await mount({
      threads: [thread("one"), thread("new")],
      state: { focused: { one: NOW } },
      settings: { focusLimit: 1 },
      focusSet,
    });
    await waitFor(() => expect(heading(slot.container, "Moving")?.closest("section")?.textContent).toContain("1"));
    fireEvent.keyDown(slot.container.querySelector('[data-jb-flow-row="new"]')!, { key: "f" });
    const dialog = await within(document.body).findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Keep all" }));
    await waitFor(() => expect(focusSet).toHaveBeenCalledTimes(1));
    expect(focusSet).toHaveBeenCalledWith(expect.objectContaining({ threadId: "new", focused: true }));
  });

  const dueIn = (ms: number, source: "agent" | "you" = "agent") => ({ at: NOW + ms, reason: "invoices fall due", source, setAt: NOW });

  it("a thread due tomorrow leads Now without Focus, and says so", async () => {
    const slot = await mount({
      threads: [thread("focused", { latestAttentionAt: NOW - 90 * HOUR }), thread("due", { latestAttentionAt: NOW - 27 * HOUR })],
      state: {
        awaiting: { focused: NOW - 90 * HOUR, due: NOW - 27 * HOUR },
        focused: { focused: NOW },
        due: { due: dueIn(10 * HOUR) },
      },
    });
    await waitFor(() => expect(rowsUnder(slot.container, "Now")).toEqual(["due", "focused"]));
    expect(slot.container.querySelector('[data-jb-flow-row="due"]')?.textContent).toMatch(/due (today|tomorrow) · Waiting for your answer/);
  });

  it("a date far off shows on the row in its lane", async () => {
    const slot = await mount({ threads: [thread("later")], state: { due: { later: dueIn(10 * 24 * HOUR) } } });
    await waitFor(() => expect(slot.container.querySelector('[data-jb-flow-row="later"]')?.textContent).toMatch(/due \d+ \w+/));
    expect(rowsUnder(slot.container, "Now")).toEqual([]);
  });

  it("a snoozed thread due within a day shows in Now, once", async () => {
    const slot = await mount({
      threads: [thread("sleeping", { sectionId: "sec_snoozed" })],
      state: { snoozedSectionId: "sec_snoozed", due: { sleeping: dueIn(HOUR) }, awaiting: { sleeping: NOW - HOUR } },
    });
    await waitFor(() => expect(rowsUnder(slot.container, "Now")).toEqual(["sleeping"]));
    expect(slot.container.querySelectorAll('[data-jb-flow-row="sleeping"]').length).toBe(1);
  });

  it("d opens the date dialog, and a preset sets the end of that day", async () => {
    const dueSet = vi.fn(() => ({ ok: true }));
    const slot = await mount({ threads: [thread("a"), thread("b")], state: { focused: { b: NOW } }, dueSet });
    await waitFor(() => expect(heading(slot.container, "Moving")).toBeDefined());
    fireEvent.keyDown(slot.container.querySelector('[data-jb-flow-row="a"]')!, { key: "d" });
    const dialog = await within(document.body).findByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("What falls due"), { target: { value: "contract" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Tomorrow" }));
    await waitFor(() => expect(dueSet).toHaveBeenCalledTimes(1));
    const input = (dueSet.mock.calls[0] as unknown as [{ threadId: string; at: number; reason: string }])[0];
    expect(input.threadId).toBe("a");
    expect(input.reason).toBe("contract");
    const tomorrow = new Date();
    tomorrow.setDate(tomorrow.getDate() + 1);
    tomorrow.setHours(23, 59, 59, 999);
    expect(input.at).toBe(tomorrow.getTime());
    await waitFor(() => expect(within(document.body).queryByRole("dialog")).toBeNull());
  });

  it("the dialog says who set a date, and clears it", async () => {
    const dueSet = vi.fn(() => ({ ok: true }));
    const slot = await mount({ threads: [thread("a")], state: { due: { a: dueIn(240 * HOUR) } }, dueSet });
    await waitFor(() => expect(slot.container.querySelector('[data-jb-flow-row="a"]')?.textContent).toMatch(/due \d+ \w+/));
    fireEvent.keyDown(slot.container.querySelector('[data-jb-flow-row="a"]')!, { key: "d" });
    const dialog = await within(document.body).findByRole("dialog");
    expect(dialog.textContent).toContain("Set by the agent.");
    fireEvent.click(within(dialog).getByRole("button", { name: "Clear date" }));
    await waitFor(() => expect(dueSet).toHaveBeenCalledWith(expect.objectContaining({ threadId: "a", at: null, reason: null })));
  });

  it("a date it can't read shows an error and stays open", async () => {
    const dueSet = vi.fn(() => ({ ok: true }));
    const slot = await mount({ threads: [thread("a"), thread("b")], state: { focused: { b: NOW } }, dueSet });
    await waitFor(() => expect(heading(slot.container, "Moving")).toBeDefined());
    fireEvent.keyDown(slot.container.querySelector('[data-jb-flow-row="a"]')!, { key: "d" });
    const dialog = await within(document.body).findByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("Custom due date"), { target: { value: "soon" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Set" }));
    await within(dialog).findByRole("alert");
    expect(dueSet).not.toHaveBeenCalled();
  });

  it("with the setting off there's no due chip and no d key", async () => {
    const dueSet = vi.fn(() => ({ ok: true }));
    const slot = await mount({
      threads: [thread("a"), thread("blocked", { hasPendingInteraction: true })],
      state: { due: { a: dueIn(HOUR) } },
      settings: { nowQueue: false },
      dueSet,
    });
    await waitFor(() => expect(rowsUnder(slot.container, "Needs me")).toEqual(["blocked"]));
    const row = slot.container.querySelector('[data-jb-flow-row="a"]')!;
    expect(row.textContent).not.toMatch(/due|overdue/);
    fireEvent.keyDown(row, { key: "d" });
    expect(within(document.body).queryByRole("dialog")).toBeNull();
  });

  const workspaces = { workspaces: [{ id: "w", name: "Acme", projectIds: ["p1"], sectionIds: [], pluginIds: [], sectionOrder: [] }], threadWorkspaces: {} };
  const mountBar = async (settings: Record<string, unknown>, threads: PluginSidebarThread[], state: Partial<FlowState>) => {
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    const app = await loadPluginApp(() => import("./app"));
    return renderSlot(app.appOverlays.find((overlay) => overlay.id === "workspace-topbar")!, {}, {
      settings: { workspaces: true, ...settings },
      rpc: { state_get: () => ({ ...baseState, ...state }), workspaces_get: () => workspaces } as never,
      sidebarThreads: { status: "ready", projects, threads, sections: [] },
    });
  };

  it("a workspace tab counts what's waiting on you now, not everything in its Now", async () => {
    const slot = await mountBar(
      { nowQueue: true },
      [thread("asked", { latestAttentionAt: NOW - 18 * HOUR }), thread("blocked", { hasPendingInteraction: true }), thread("cold", { latestAttentionAt: NOW - 44 * HOUR })],
      { awaiting: { asked: NOW - 18 * HOUR }, focused: { asked: NOW, cold: NOW } },
    );
    const tab = await slot.findByRole("tab", { name: "Acme" });
    await waitFor(() => expect(tab.querySelector(".jf-workspace-needs-you")?.textContent).toBe("2"));
    expect(tab.getAttribute("aria-description")).toContain("2 waiting on you now");
    expect(tab.querySelector(".jf-workspace-attention")).toBeNull();
  });

  it("with the setting off, a tab shows only its dot", async () => {
    const slot = await mountBar(
      { nowQueue: false },
      [thread("blocked", { hasPendingInteraction: true })],
      { focused: { blocked: NOW } },
    );
    const tab = await slot.findByRole("tab", { name: "Acme" });
    await waitFor(() => expect(tab.querySelector(".jf-workspace-attention")).not.toBeNull());
    expect(tab.querySelector(".jf-workspace-needs-you")).toBeNull();
    expect(tab.getAttribute("aria-description")).not.toContain("waiting on you");
  });

  it("a tab's waiting-on-you count opens that workspace's Catch up deck, and the rest of the tab only switches", async () => {
    const opened = vi.fn();
    window.addEventListener(CATCH_UP_EVENT, opened);
    try {
      const slot = await mountBar({ nowQueue: true, catchUp: true }, [thread("blocked", { hasPendingInteraction: true })], {});
      const tab = await slot.findByRole("tab", { name: "Acme" });
      await waitFor(() => expect(tab.querySelector(".jf-workspace-needs-you")?.textContent).toBe("1"));
      const count = tab.querySelector(".jf-workspace-needs-you")!;
      expect(count.getAttribute("title")).toBe("1 waiting on you now. Click to open it in Catch up");
      fireEvent.click(tab);
      expect(tab.getAttribute("aria-selected")).toBe("true");
      expect(opened).not.toHaveBeenCalled();
      fireEvent.click(slot.getByRole("tab", { name: "All" }));
      fireEvent.click(count);
      expect(tab.getAttribute("aria-selected")).toBe("true");
      expect(opened).toHaveBeenCalledTimes(1);
      // On the Catch up page the deck follows the tab, so nothing navigates away from it.
      const page = document.body.appendChild(document.createElement("div"));
      page.className = "jf-catchup";
      page.dataset.variant = "page";
      act(() => selectWorkspace(null));
      const before = slot.inspection.navigateCalls.length;
      expect(before).toBeGreaterThan(0);
      fireEvent.click(count);
      expect(tab.getAttribute("aria-selected")).toBe("true");
      expect(slot.inspection.navigateCalls.length).toBe(before);
      expect(opened).toHaveBeenCalledTimes(2);
      page.remove();
    } finally {
      window.removeEventListener(CATCH_UP_EVENT, opened);
      selectWorkspace(null);
      setWorkspacesEnabled(false);
      sessionStorage.clear();
    }
  });

  it("without Catch up the count is only a count", async () => {
    const opened = vi.fn();
    window.addEventListener(CATCH_UP_EVENT, opened);
    try {
      const slot = await mountBar({ nowQueue: true }, [thread("blocked", { hasPendingInteraction: true })], {});
      const tab = await slot.findByRole("tab", { name: "Acme" });
      await waitFor(() => expect(tab.querySelector(".jf-workspace-needs-you")?.textContent).toBe("1"));
      const count = tab.querySelector(".jf-workspace-needs-you")!;
      expect(count.hasAttribute("title")).toBe(false);
      fireEvent.click(count);
      expect(tab.getAttribute("aria-selected")).toBe("true");
      expect(opened).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener(CATCH_UP_EVENT, opened);
      selectWorkspace(null);
      setWorkspacesEnabled(false);
      sessionStorage.clear();
    }
  });

  it("the Now header opens the same threads as Catch up cards, only with Catch up on", async () => {
    const opened = vi.fn();
    window.addEventListener(CATCH_UP_EVENT, opened);
    try {
      const on = await mount({ threads: [thread("blocked", { hasPendingInteraction: true })], settings: { catchUp: true } });
      await waitFor(() => expect(rowsUnder(on.container, "Now")).toEqual(["blocked"]));
      fireEvent.click(within(on.container).getByRole("button", { name: "Catch up" }));
      expect(opened).toHaveBeenCalledTimes(1);
      on.lifecycle.unmount();
      const off = await mount({ threads: [thread("blocked", { hasPendingInteraction: true })] });
      await waitFor(() => expect(rowsUnder(off.container, "Now")).toEqual(["blocked"]));
      expect(within(off.container).queryByRole("button", { name: "Catch up" })).toBeNull();
      off.lifecycle.unmount();
      // Without the Now queue, Needs me carries the same shortcut.
      const needs = await mount({ threads: [thread("blocked", { hasPendingInteraction: true })], settings: { nowQueue: false, catchUp: true } });
      await waitFor(() => expect(rowsUnder(needs.container, "Needs me")).toEqual(["blocked"]));
      fireEvent.click(within(needs.container).getByRole("button", { name: "Catch up" }));
      expect(opened).toHaveBeenCalledTimes(2);
    } finally {
      window.removeEventListener(CATCH_UP_EVENT, opened);
    }
  });

  it("a workspace tab counts a subthread that's waiting on you, as Now does, but not as a thread of its own", async () => {
    const slot = await mountBar(
      { nowQueue: true },
      [
        thread("parent"),
        thread("child", { parentThreadId: "parent", hasPendingInteraction: true }),
        // A subthread goes with its row: a pinned row keeps it out of Now, a snoozed one out of the tab.
        thread("pinned", { isPinned: true, pinnedAt: NOW }),
        thread("pinned-child", { parentThreadId: "pinned", hasPendingInteraction: true }),
        thread("sleeper", { sectionId: "snoozed" }),
        thread("sleeper-child", { parentThreadId: "sleeper", hasPendingInteraction: true }),
      ],
      { snoozedSectionId: "snoozed" },
    );
    const tab = await slot.findByRole("tab", { name: "Acme" });
    await waitFor(() => expect(tab.querySelector(".jf-workspace-needs-you")?.textContent).toBe("1"));
    expect(tab.getAttribute("aria-description")).toBe("2 threads · 2 need attention · 1 waiting on you now");
  });

  it("with the setting off, a subthread that needs you lights its tab's dot", async () => {
    const slot = await mountBar({ nowQueue: false }, [thread("parent"), thread("child", { parentThreadId: "parent", hasPendingInteraction: true })], {});
    const tab = await slot.findByRole("tab", { name: "Acme" });
    await waitFor(() => expect(tab.querySelector(".jf-workspace-attention")).not.toBeNull());
    expect(tab.getAttribute("aria-description")).toBe("1 thread · 1 needs attention");
  });

  it("actionable rows give the title and reason separate lines and keep tags in the details", async () => {
    const slot = await mount({
      threads: [thread("asked", { latestAttentionAt: NOW - 18 * HOUR }), thread("lane")],
      state: {
        awaiting: { asked: NOW - 18 * HOUR },
        focused: { asked: NOW },
        due: { asked: { at: NOW + 10 * HOUR, reason: null, source: "agent", setAt: NOW } },
        tags: { asked: ["payments"], lane: ["perf"] },
      },
    });
    await waitFor(() => expect(rowsUnder(slot.container, "Now")).toEqual(["asked"]));
    const row = slot.container.querySelector('[data-jb-flow-row="asked"]')!;
    expect(row.querySelector("[data-jb-flow-row-title]")?.nextElementSibling).toBe(row.querySelector("[data-jb-flow-reason]"));
    const chip = row.querySelector("[data-jb-flow-reason]")!;
    expect(chip.className).toContain("truncate");
    expect(chip.className).not.toContain("shrink-0");
    expect(chip.getAttribute("title")).toContain("you 18h");
    expect(row.textContent).not.toContain("#payments");
    expect(slot.container.querySelector('[data-jb-flow-row="lane"]')?.textContent).not.toContain("#perf");
  });
});


describe("Workspace color on rows", () => {
  afterEach(() => {
    cleanup();
    selectWorkspace(null);
    setWorkspacesEnabled(false);
    sessionStorage.clear();
  });
  const colored = {
    workspaces: [
      { id: "acme", name: "Acme", projectIds: ["p1"], sectionIds: [], pluginIds: [], sectionOrder: [], color: "teal" },
      { id: "globex", name: "Globex", projectIds: ["p2"], sectionIds: [], pluginIds: [], sectionOrder: [] },
    ],
    threadWorkspaces: {},
  };
  const dot = (container: HTMLElement, id: string) => container.querySelector(`[data-jb-flow-row="${id}"] .jf-workspace-color-dot`);
  const listed = (container: HTMLElement, id: string) => container.querySelector(`[data-jb-flow-row="${id}"]`) !== null;
  const threads = () => [thread("in-acme"), thread("in-globex", { projectId: "p2" }), thread("loose", { projectId: "p3" })];

  it("on the All tab, a row shows its workspace's color; inside a workspace it doesn't", async () => {
    setWorkspacesEnabled(true);
    const slot = await mount({ threads: threads(), settings: { workspaces: true, nowQueue: false }, rpc: { workspaces_get: () => colored } });
    await waitFor(() => expect(dot(slot.container, "in-acme")).not.toBeNull());
    const mark = dot(slot.container, "in-acme")!;
    expect(mark.closest("[data-jb-flow-row]")?.getAttribute("data-jf-color")).toBe("teal");
    expect(mark.getAttribute("aria-label")).toBe("Workspace: Acme");
    // A workspace without a color, and a thread in no workspace, have no dot,
    // but keep its room so the titles line up.
    const slotOf = (id: string) => slot.container.querySelector(`[data-jb-flow-row="${id}"] .jf-workspace-dot-slot`);
    expect(listed(slot.container, "in-globex")).toBe(true);
    expect(dot(slot.container, "in-globex")).toBeNull();
    expect(dot(slot.container, "loose")).toBeNull();
    expect(slotOf("in-globex")?.getAttribute("aria-hidden")).toBe("true");
    expect(slotOf("loose")).not.toBeNull();
    expect(slotOf("in-acme")).toBeNull();

    // Every row there is Acme's: the dot would say nothing.
    selectWorkspace("acme");
    await waitFor(() => expect(listed(slot.container, "in-globex")).toBe(false));
    expect(slot.getByRole("navigation", { name: "Triage" }).getAttribute("data-jf-color")).toBe("teal");
    expect(listed(slot.container, "in-acme")).toBe(true);
    expect(dot(slot.container, "in-acme")).toBeNull();
    expect(slotOf("in-acme")).toBeNull();
  });

  it("with Workspaces off, rows carry no workspace color", async () => {
    const slot = await mount({ threads: threads(), settings: { workspaces: false, nowQueue: false }, rpc: { workspaces_get: () => colored } });
    await waitFor(() => expect(listed(slot.container, "in-acme")).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(dot(slot.container, "in-acme")).toBeNull();
  });
});

describe("Continue through Now", () => {
  afterEach(() => {
    cleanup();
    localStorage.clear();
    selectWorkspace(null);
    setWorkspacesEnabled(false);
  });

  function Host() {
    const composer = useComposer();
    return <><button onClick={() => void composer.submit()}>Send test draft</button><NextInNowBanner /></>;
  }

  function mountContinuation(enabled = true, customThreads?: PluginSidebarThread[]) {
    const threads = customThreads ?? ["a", "b", "c", "other"].map((id, index) =>
      thread(id, { isUnread: true, projectId: id === "other" ? "p2" : "p1", latestAttentionAt: NOW + index - HOUR, displayTitle: `Thread ${id}` }));
    let flow = { ...baseState, awaiting: { a: NOW, b: NOW, c: NOW, other: NOW } } as FlowState;
    const slot = renderSlot({ component: Host }, {}, {
      settings: { nowQueue: enabled, workspaces: true },
      composer: { scope: { kind: "thread", threadId: "b" }, text: "Proceed" },
      rpc: {
        state_get: () => flow,
        workspaces_get: () => ({ workspaces: [{ id: "w", name: "Team", projectIds: ["p1"], sectionIds: [], pluginIds: [], sectionOrder: [] }], threadWorkspaces: {} }),
      },
      sidebarThreads: { status: "ready", projects, threads, sections: [] },
    });
    return { slot, update: async (awaiting: Record<string, number>) => {
      flow = { ...flow, awaiting };
      await slot.behavior.emitRealtime("jb-flow-changed", null);
    } };
  }

  it("keeps the conversation after submitting, preserves the answered row’s position and opens the named next thread on request", async () => {
    setWorkspacesEnabled(true);
    selectWorkspace("w");
    const { slot, update } = mountContinuation();
    expect(slot.queryByRole("region", { name: "Now queue" })).toBeNull();
    fireEvent.click(slot.getByText("Send test draft"));
    const next = await slot.findByRole("button", { name: "Next in Now: Thread c" });
    await update({ a: NOW, c: NOW, other: NOW });
    await waitFor(() => expect(slot.inspection.rpcCalls.filter((call) => call.method === "state_get").length).toBeGreaterThan(1));
    expect(slot.inspection.navigateCalls).toEqual([]);
    next.focus();
    expect(document.activeElement).toBe(next);
    fireEvent.click(next);
    expect(slot.inspection.navigateCalls).toEqual([expect.objectContaining({ method: "toThread", threadId: "c" })]);
  });

  it("follows the selected tab’s sibling order when it changes after submitting", async () => {
    setWorkspacesEnabled(true);
    selectWorkspace("w");
    const { slot } = mountContinuation(true, [
      thread("b"),
      thread("a", { parentThreadId: "b", createdAt: NOW - 4 * HOUR, updatedAt: NOW }),
      thread("c", { parentThreadId: "b", createdAt: NOW - 2 * HOUR, updatedAt: NOW - HOUR }),
    ]);
    fireEvent.click(slot.getByText("Send test draft"));
    await slot.findByRole("button", { name: "Next in Now: a" });
    act(() => saveSidebarView("w", { group: "triage", sort: "created" }));
    await slot.findByRole("button", { name: "Next in Now: c" });
  });

  it("tracks the workspace after a local choice, ignores other panes and resets for a new thread", async () => {
    setWorkspacesEnabled(true);
    selectWorkspace("w");
    const { slot, update } = mountContinuation();
    act(() => notifyReplyChoiceSent("elsewhere"));
    expect(slot.queryByRole("region")).toBeNull();
    act(() => notifyReplyChoiceSent("b"));
    await slot.findByRole("button", { name: "Next in Now: Thread c" });
    await update({ other: NOW });
    await slot.findByText("You’re all caught up.");
    expect(slot.inspection.navigateCalls).toEqual([]);
    await slot.behavior.setComposerScope({ kind: "thread", threadId: "c" });
    expect(slot.queryByRole("region")).toBeNull();
  });

  it("stays hidden with Now off", async () => {
    const { slot } = mountContinuation(false);
    fireEvent.click(slot.getByText("Send test draft"));
    act(() => notifyReplyChoiceSent("b"));
    expect(slot.queryByRole("region")).toBeNull();
  });
});
