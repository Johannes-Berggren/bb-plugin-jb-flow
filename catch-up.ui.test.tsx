import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import type { FlowState } from "./server";
import type { WorkspaceState } from "./workspaces";
import { selectWorkspace, setWorkspacesEnabled } from "./workspace-client";
import { COUNTS_KEY } from "./catch-up-counts";
import { CATCH_UP_EVENT, dayOf } from "./catch-up-model";
import { DeckClient } from "./deck-client";
import type { DeckView } from "./deck-control";
import { forgetCatchUp, reloadCatchUp } from "./catch-up";

// The harness serves one fixed thread list. `setThreads` swaps it while a deck is
// mounted, as bb does when a thread finishes or is read somewhere else.
const live = vi.hoisted(() => ({ threads: null as unknown[] | null, listeners: new Set<() => void>() }));
vi.mock(import("@get-bb/plugin-sdk/app"), async (importOriginal) => {
  const sdk = await importOriginal();
  const { useMemo, useSyncExternalStore } = await import("react");
  const subscribe = (listener: () => void) => {
    live.listeners.add(listener);
    return () => {
      live.listeners.delete(listener);
    };
  };
  return {
    ...sdk,
    experimental_useSidebarThreads: () => {
      const base = sdk.experimental_useSidebarThreads();
      const threads = useSyncExternalStore(subscribe, () => live.threads);
      return useMemo(() => (threads === null ? base : { ...base, threads: threads as typeof base.threads }), [base, threads]);
    },
  };
});
function setThreads(next: PluginSidebarThread[] | null) {
  act(() => {
    live.threads = next;
    for (const listener of live.listeners) listener();
  });
}

const NOW = Date.now();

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

function thread(id: string, title: string, overrides: Partial<PluginSidebarThread> = {}): PluginSidebarThread {
  return {
    id,
    title,
    displayTitle: title,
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
    activity: { workflows: 0, backgroundAgents: 0, backgroundCommands: 0, planMode: 0 },
    indicator: "unread-success",
    indicatorLabel: null,
    isUnread: true,
    isPinned: false,
    pinnedAt: null,
    pinSortKey: null,
    isArchived: false,
    archivedAt: null,
    href: `/projects/p1/threads/${id}`,
    isHidden: false,
    environment: null,
    host: null,
    createdAt: NOW - 86_400_000,
    updatedAt: NOW - 3_600_000,
    lastReadAt: NOW - 7_200_000,
    latestAttentionAt: NOW - 3_600_000,
    ...overrides,
  };
}

const projects = [
  { id: "p1", name: "web-app", isPersonal: false, href: "/projects/p1", settingsHref: "/projects/p1/settings" },
  { id: "p2", name: "billing-api", isPersonal: false, href: "/projects/p2", settingsHref: "/projects/p2/settings" },
];

const threads = [
  thread("a", "Fix billing export", { hasPendingInteraction: true, indicator: "waiting-for-input", latestAttentionAt: NOW - 50_000 }),
  thread("c", "Mail templates", { latestAttentionAt: NOW - 40_000 }),
  thread("d", "Release notes", { projectId: "p2", latestAttentionAt: NOW - 30_000 }),
  thread("b", "Deploy the worker", { status: "active", projectId: "p2" }),
  thread("r", "Already read", { isUnread: false }),
];

function card() {
  return { since: { turns: 2, yourPrompts: 1, otherPrompts: 0, more: false, firstAt: NOW - 60_000 } };
}

type MountOptions = {
  settings?: Record<string, boolean>;
  state?: Partial<FlowState>;
  workspaces?: WorkspaceState;
  threads?: PluginSidebarThread[];
  rpc?: Record<string, (input: never) => unknown>;
  slot?: "overlay" | "panel";
};

async function mount(options: MountOptions = {}) {
  const app = await loadPluginApp(() => import("./app"));
  const registration =
    options.slot === "panel"
      ? app.navPanels.find((item) => item.id === "catch-up")!
      : app.appOverlays.find((item) => item.id === "catch-up")!;
  const state = { ...baseState, ...options.state };
  const Surface = registration.component as React.ComponentType<{ subPath: string }>;
  const Overlay = app.appOverlays.find((item) => item.id === "catch-up")!.component as React.ComponentType;
  const withController = () => <>
    <DeckClient threadId="r" panes={null} toggleFocus={async () => true} />
    {options.slot === "panel" && <Overlay />}
    <Surface subPath="" />
  </>;
  return renderSlot(
    (options.settings?.streamDeck ? { component: withController } : registration) as never,
    { subPath: "" } as never,
    {
      settings: { catchUp: true, ...options.settings },
      rpc: {
        state_get: () => state,
        workspaces_get: () => options.workspaces ?? { workspaces: [], threadWorkspaces: {} },
        catch_up_card: () => card(),
        thread_reply: () => ({ ok: true }),
        snooze: (input: { until?: number }) => ({ until: input.until ?? NOW, note: null, fromSectionId: null, snoozedAt: NOW }),
        unsnooze: () => ({ removed: true }),
        archive: (input: { threadIds: string[] }) => ({ archived: input.threadIds.length, failed: [] }),
        ...options.rpc,
      } as never,
      sidebarThreads: { status: "ready", threads: options.threads ?? threads, projects, sections: [] },
      sdk: {
        subscribe: (() => () => {}) as never,
        threads: {
          markRead: (async () => ({})) as never,
          markUnread: (async () => ({})) as never,
          unarchive: (async () => ({})) as never,
        },
      },
      realtimeConnectionState: "connected",
    },
  );
}

const deck = () => document.querySelector<HTMLElement>(".jf-catchup")!;
const press = (key: string, init: Record<string, unknown> = {}) => fireEvent.keyDown(deck(), { key, ...init });
const title = () => document.querySelector(".jf-catchup-title")?.textContent;

function addEditor(text = "") {
  const field = document.createElement("div");
  field.setAttribute("contenteditable", "true");
  field.setAttribute("role", "textbox");
  field.tabIndex = 0;
  field.textContent = text;
  deck().querySelector(".jf-catchup-chat")!.append(field);
  return field;
}

async function openDeck() {
  act(() => {
    window.dispatchEvent(new CustomEvent(CATCH_UP_EVENT));
  });
  await waitFor(() => expect(document.querySelector(".jf-catchup-card")).not.toBeNull());
}

const marks = (slot: Awaited<ReturnType<typeof mount>>, method: string) =>
  slot.sdkCalls.filter((call) => call.method === method).map((call) => (call.args[0] as { threadId: string }).threadId);

beforeEach(() => {
  vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  forgetCatchUp();
});
afterEach(() => {
  cleanup();
  live.threads = null;
  selectWorkspace(null);
  setWorkspacesEnabled(false);
  sessionStorage.clear();
  vi.restoreAllMocks();
});

describe("Catch up", () => {
  it.each(["panel", "overlay"] as const)("controls the visible %s and never the pane behind it", async (variant) => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    let token = "";
    let view: DeckView | null = null;
    const current = () => view!;
    let action = "";
    const ack = vi.fn(() => ({ ok: true }));
    const slot = await mount({
      slot: variant,
      settings: { streamDeck: true },
      rpc: {
        deck_report: (report: { client: string; revision: number; view: DeckView | null }) => {
          token = report.client + "." + report.revision;
          view = report.view;
          return { ok: true };
        },
        deck_take: () => ({ action, value: action === "preset" ? "tomorrow" : "1" }),
        deck_ack: ack,
      },
    });
    async function trigger(name: string, expected = token) {
      action = name;
      const before = ack.mock.calls.length;
      await slot.behavior.emitRealtime("jb-flow-deck", { token: expected, id: String(before) });
      if (token !== expected && ack.mock.calls.length === before) return;
      await waitFor(() => expect(ack.mock.calls.length).toBeGreaterThan(before));
    }
    if (variant === "overlay") {
      await waitFor(() => expect(current()?.count).toBe(3));
      expect(current().threadId).toBe("r");
      await trigger("catch-up");
    }
    await waitFor(() => expect(current()?.threadId).toBe("a"));
    expect(current().actions).not.toContain("answer");
    expect(current().catchUp).toMatchObject({ at: 1, of: 3, mode: "card" });
    // The embedded BB composer focuses itself a frame after mounting.
    const field = addEditor();
    act(() => deck().focus());
    act(() => field.focus());
    expect(document.activeElement).toBe(deck());
    expect(current().catchUp?.mode).toBe("card");
    expect(current().actions).toContain("done");
    await trigger("reply");
    expect(within(deck()).getByTestId("bb-thread-chat").getAttribute("data-focus-request")).toBe("1");
    act(() => field.focus());
    await waitFor(() => expect(current().catchUp?.mode).toBe("editing"));
    expect(current().actions).toEqual(["back"]);
    await trigger("back");
    await waitFor(() => expect(current().catchUp?.mode).toBe("card"));
    field.remove();
    const old = token;
    await trigger("keep");
    await waitFor(() => expect(current().threadId).toBe("c"));
    const next = addEditor();
    act(() => next.focus());
    expect(document.activeElement).toBe(deck());
    expect(current().actions).toContain("answer");
    await trigger("done", old);
    expect(marks(slot, "threads.markRead")).toEqual([]);
    await trigger("snooze");
    await waitFor(() => expect(current().catchUp?.mode).toBe("snooze"));
    expect(current().catchUp?.presets.map((p) => p.when)).toContain("tomorrow");
    await trigger("preset");
    await waitFor(() => expect(current().threadId).toBe("d"));
    expect(marks(slot, "threads.markRead")).toEqual(["c"]);
    const last = addEditor();
    act(() => deck().focus());
    if (variant === "panel") fireEvent.pointerDown(last);
    else press("Tab");
    act(() => last.focus());
    await waitFor(() => expect(current().catchUp?.mode).toBe("editing"));
    expect(document.activeElement).toBe(last);
    await trigger("back");
    await waitFor(() => expect(current().catchUp?.mode).toBe("card"));
    await trigger("undo");
    await waitFor(() => expect(current().threadId).toBe("c"));
    await trigger("answer");
    await waitFor(() => expect(current().actions).not.toContain("answer"));
    expect(slot.rpcCalls.filter((call) => call.method === "thread_reply").map((call) => call.input)).toEqual([{ threadId: "c", text: "1" }]);
    await trigger("done");
    await waitFor(() => expect(current().threadId).toBe("d"));
    expect(current().actions).not.toContain("undo");
    await trigger("back");
    await waitFor(() => expect(current().catchUp).toBeNull());
    expect(!!document.querySelector(".jf-catchup")).toBe(variant === "panel");
    await trigger("catch-up");
    await waitFor(() => expect(current().threadId).toBe("d"));
  });

  it.each([
    { streamDeck: true },
    { streamDeck: false },
  ])("preserves editor focus with a draft (controller $streamDeck)", async ({ streamDeck }) => {
    await mount({ settings: { streamDeck } });
    await openDeck();
    const field = addEditor("Unsent draft");
    act(() => deck().focus());
    act(() => field.focus());
    expect(document.activeElement).toBe(field);
    expect(field.textContent).toBe("Unsent draft");
  });

  it("keeps the card's keys when the thread's composer focuses itself, with no controller", async () => {
    await mount();
    await openDeck();
    expect(title()).toBe("Fix billing export");
    // The embedded BB composer focuses itself a frame after mounting.
    const field = addEditor();
    act(() => deck().focus());
    act(() => field.focus());
    expect(document.activeElement).toBe(deck());
    press("ArrowRight");
    await waitFor(() => expect(title()).not.toBe("Fix billing export"));
    // A pointer or Tab into the composer is the user's own choice, and stays.
    const second = title();
    const next = addEditor();
    act(() => deck().focus());
    fireEvent.pointerDown(next);
    act(() => next.focus());
    expect(document.activeElement).toBe(next);
    press("ArrowLeft");
    await waitFor(() => expect(title()).not.toBe(second));
    const last = addEditor();
    act(() => deck().focus());
    press("Tab");
    act(() => last.focus());
    expect(document.activeElement).toBe(last);
  });

  it("keeps the card's keys when the page behind the dialog focuses itself", async () => {
    await mount();
    await openDeck();
    // bb's home composer focuses itself when a workspace tab opens its page under the deck.
    const behind = document.createElement("div");
    behind.setAttribute("aria-hidden", "true");
    const pageField = behind.appendChild(document.createElement("input"));
    document.body.append(behind);
    try {
      act(() => pageField.focus());
      expect(document.activeElement).toBe(deck());
      // The card's composer then focuses itself, whatever had focus, and again as it settles.
      const field = addEditor();
      const button = deck().querySelector<HTMLElement>(".jf-catchup-done")!;
      act(() => button.focus());
      expect(document.activeElement).toBe(button);
      act(() => field.focus());
      expect(document.activeElement).toBe(deck());
      act(() => field.focus());
      expect(document.activeElement).toBe(deck());
      press("ArrowRight");
      await waitFor(() => expect(title()).not.toBe("Fix billing export"));
    } finally {
      behind.remove();
    }
  });

  it("lets a focus into the composer stay once the card has settled", async () => {
    await mount();
    await openDeck();
    const field = addEditor();
    act(() => deck().focus());
    const clock = vi.spyOn(performance, "now");
    try {
      clock.mockReturnValue(1_000);
      act(() => field.focus());
      expect(document.activeElement).toBe(deck());
      clock.mockReturnValue(1_700);
      act(() => field.focus());
      expect(document.activeElement).toBe(field);
    } finally {
      clock.mockRestore();
    }
  });

  it("does nothing while the setting is off", async () => {
    await mount({ settings: { catchUp: false } });
    act(() => {
      window.dispatchEvent(new CustomEvent(CATCH_UP_EVENT));
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(document.querySelector(".jf-catchup")).toBeNull();
  });

  it("deals unread threads, needs-you first, and skips running and read ones", async () => {
    await mount();
    await openDeck();
    expect(title()).toBe("Fix billing export");
    expect(deck().textContent).toContain("1 of 3");
    // The sidebar's words for why it waits.
    expect(deck().querySelector(".jf-catchup-tier")!.textContent).toBe("Waiting for your answer");
    // The card's meta line loads after the card: wait for it.
    await waitFor(() => expect(deck().textContent).toContain("2 new turns"));
    // One time on the meta line, not "1h ago … since 1h ago".
    expect(deck().textContent).not.toContain("since ");
  });

  it("opens the thread from its title", async () => {
    const slot = await mount();
    await openDeck();
    fireEvent.click(within(deck()).getByRole("button", { name: "Fix billing export" }));
    await waitFor(() => expect(slot.navigateCalls).toContainEqual({ method: "toThread", threadId: "a", options: undefined }));
  });

  it("→ marks read and moves on; ← keeps it unread; z undoes", async () => {
    const slot = await mount();
    await openDeck();
    press("ArrowRight");
    await waitFor(() => expect(title()).toBe("Mail templates"));
    expect(marks(slot, "threads.markRead")).toEqual(["a"]);
    press("ArrowLeft");
    await waitFor(() => expect(title()).toBe("Release notes"));
    expect(marks(slot, "threads.markRead")).toEqual(["a"]);
    press("z");
    await waitFor(() => expect(title()).toBe("Mail templates"));
    press("z");
    await waitFor(() => expect(title()).toBe("Fix billing export"));
    await waitFor(() => expect(marks(slot, "threads.markUnread")).toEqual(["a"]));
  });

  it("embeds the thread with its composer; r focuses it, and showing never marks read", async () => {
    const slot = await mount();
    await openDeck();
    const chat = () => within(deck()).getByTestId("bb-thread-chat");
    expect(chat().getAttribute("data-thread-id")).toBe("a");
    expect(chat().getAttribute("data-variant")).toBe("compact");
    expect(chat().getAttribute("data-focus-request")).toBe("0");
    await waitFor(() => expect(deck().textContent).toContain("2 new turns · 1 prompt from you · "));
    press("r");
    await waitFor(() => expect(chat().getAttribute("data-focus-request")).toBe("1"));
    press("u");
    await waitFor(() => expect(chat().getAttribute("data-thread-id")).toBe("c"));
    expect(chat().getAttribute("data-focus-request")).toBe("0");
    expect(marks(slot, "threads.markRead")).toEqual([]);
  });

  it("lists open PRs and folds away merged ones", async () => {
    const pr = (number: number, state: string, attention: string) => ({
      repo: "acme/web-app", number, title: `Change ${number}`, url: `https://github.com/acme/web-app/pull/${number}`,
      state, attention, base: "main", head: `b${number}`, stackedOn: null, checkedAt: NOW, mergedAt: state === "merged" ? NOW - 1000 : null,
    });
    await mount({ state: { threadPrs: { a: [pr(1, "merged", "merged"), pr(2, "merged", "merged"), pr(3, "open", "checks_failed")] } as never } });
    await openDeck();
    await waitFor(() => expect(deck().textContent).toContain("#3"));
    expect(deck().textContent).not.toContain("Change 1");
    expect(deck().textContent).toContain("#1 merged · #2 merged");
    expect(deck().querySelector(".jf-catchup-prs")!.hasAttribute("data-closed-only")).toBe(false);
    fireEvent.click(within(deck()).getByRole("button", { name: "2 merged or closed PRs" }));
    await waitFor(() => expect(deck().textContent).toContain("Change 1"));
  });

  it("marks a PR list with nothing open so phones can fold it away", async () => {
    const merged = {
      repo: "acme/web-app", number: 7, title: "Change 7", url: "https://github.com/acme/web-app/pull/7",
      state: "merged", attention: "merged", base: "main", head: "b7", stackedOn: null, checkedAt: NOW, mergedAt: NOW - 1000,
    };
    await mount({ state: { threadPrs: { a: [merged] } as never } });
    await openDeck();
    await waitFor(() => expect(deck().querySelector(".jf-catchup-prs")).not.toBeNull());
    expect(deck().querySelector(".jf-catchup-prs")!.hasAttribute("data-closed-only")).toBe(true);
  });

  it("holds an archive for undo and commits it on close", async () => {
    const slot = await mount();
    await openDeck();
    press("e");
    await waitFor(() => expect(title()).toBe("Mail templates"));
    press("z");
    await waitFor(() => expect(title()).toBe("Fix billing export"));
    expect(slot.rpcCalls.some((call) => call.method === "archive")).toBe(false);
    press("e");
    await waitFor(() => expect(title()).toBe("Mail templates"));
    fireEvent.click(within(deck()).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(slot.rpcCalls.find((call) => call.method === "archive")?.input).toEqual({ threadIds: ["a"] }));
  });

  it("answers the card's question with a key, moves on, and sends once the undo window is over", async () => {
    const asked = thread("q", "Pick an export format", { isUnread: false, latestAttentionAt: NOW - 90_000 });
    const update = thread("c", "Mail templates", { latestAttentionAt: NOW - 40_000 });
    const decision = {
      ...card(),
      move: {
        mode: "choice" as const,
        title: "Which format should the export use?",
        options: [
          { n: 1, text: "CSV · opens anywhere", recommended: true },
          { n: 2, text: "Parquet · smaller files", recommended: false },
        ],
      },
      report: { done: "Compared both formats on last month's data.", next: "Pick a format.", blocked: "" },
    };
    const slot = await mount({
      threads: [asked, update],
      state: { awaiting: { q: NOW - 90_000 } },
      rpc: { catch_up_card: ((input: { threadId: string }) => (input.threadId === "q" ? decision : card())) as never },
    });
    await openDeck();
    expect(title()).toBe("Pick an export format");
    // The card leads with what was done and the question. Its options stay in the thread below: no buttons up here.
    const report = () => deck().querySelector(".jf-catchup-report")?.textContent;
    await waitFor(() => expect(report()).toBe("DoneCompared both formats on last month's data.NextWhich format should the export use?"));
    expect(within(deck().querySelector<HTMLElement>(".jf-catchup-summary")!).getAllByRole("button").map((button) => button.textContent)).toEqual(["Pick an export format"]);
    const replies = () => slot.rpcCalls.filter((call) => call.method === "thread_reply").map((call) => call.input);
    // A key with no option behind it does nothing.
    press("3");
    press("g");
    expect(title()).toBe("Pick an export format");
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      press("2");
      await waitFor(() => expect(title()).toBe("Mail templates"));
      expect(deck().textContent).toContain("Answering “Pick an export format”: 2 · Parquet · smaller files");
      // Nothing is sent inside the undo window, and Undo brings the card back.
      expect(replies()).toEqual([]);
      press("z");
      await waitFor(() => expect(title()).toBe("Pick an export format"));
      await act(() => vi.advanceTimersByTimeAsync(9_000));
      expect(replies()).toEqual([]);
      // Once the window is over the reply goes out and can't be undone.
      press("1");
      await waitFor(() => expect(title()).toBe("Mail templates"));
      await act(() => vi.advanceTimersByTimeAsync(9_000));
      expect(replies()).toEqual([{ threadId: "q", text: "1" }]);
      press("z");
      await waitFor(() => expect(deck().textContent).toContain("A sent reply can't be undone."));
      // An update card takes no answer keys.
      press("1");
      expect(title()).toBe("Mail templates");
      expect(replies()).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("names the steps on the card when the line over them is only a heading", async () => {
    const offer = thread("g", "Migrate the invoices table", { latestAttentionAt: NOW - 90_000 });
    const steps = {
      ...card(),
      move: {
        mode: "go" as const,
        title: "Next steps",
        options: [
          { n: 1, text: "Run it on staging · takes 20 minutes", recommended: false },
          { n: 2, text: "Add a dashboard", recommended: false },
        ],
      },
      report: { done: "Wrote the plan.", next: "Reply go for both.", blocked: "" },
    };
    await mount({ threads: [offer], rpc: { catch_up_card: (() => steps) as never } });
    await openDeck();
    await waitFor(() =>
      expect(deck().querySelector(".jf-catchup-report")?.textContent).toBe("DoneWrote the plan.Next1 Run it on staging · 2 Add a dashboard"),
    );
  });

  it("runs a go-list with G, sends it when the deck closes, and leaves the keys alone while a draft is open", async () => {
    const offer = thread("g", "Migrate the invoices table", { latestAttentionAt: NOW - 90_000 });
    const steps = {
      ...card(),
      move: {
        mode: "go" as const,
        title: "Path forward: staging first.",
        options: [
          { n: 1, text: "Run it on staging", recommended: false },
          { n: 2, text: "Add a dashboard", recommended: false },
        ],
      },
      report: { done: "Wrote the plan.", next: "Run step 1.", blocked: "" },
    };
    const slot = await mount({ threads: [offer], rpc: { catch_up_card: (() => steps) as never } });
    await openDeck();
    await waitFor(() => expect(deck().querySelector(".jf-catchup-report")?.textContent).toBe("DoneWrote the plan.NextPath forward: staging first."));
    // Typing in the thread's composer keeps its own keys.
    const editor = addEditor("dra");
    act(() => editor.focus());
    fireEvent.keyDown(editor, { key: "g" });
    expect(title()).toBe("Migrate the invoices table");
    editor.remove();
    act(() => deck().focus());
    press("g");
    await waitFor(() => expect(deck().textContent).toContain("You're all caught up"));
    expect(deck().textContent).toContain("1 replied");
    expect(slot.rpcCalls.some((call) => call.method === "thread_reply")).toBe(false);
    fireEvent.click(within(deck()).getAllByRole("button", { name: "Close" })[0]!);
    await waitFor(() =>
      expect(slot.rpcCalls.filter((call) => call.method === "thread_reply").map((call) => call.input)).toEqual([{ threadId: "g", text: "go" }]),
    );
    expect(marks(slot, "threads.markRead")).toEqual(["g"]);
  });

  it("doesn't send an answer to a thread that moved on, and deals the card again", async () => {
    const asked = thread("q", "Pick an export format", { isUnread: false, latestAttentionAt: NOW - 90_000 });
    const choice = {
      ...card(),
      move: { mode: "choice" as const, title: "Which format?", options: [{ n: 1, text: "CSV", recommended: false }, { n: 2, text: "Parquet", recommended: false }] },
      report: null,
    };
    const slot = await mount({ threads: [asked], state: { awaiting: { q: NOW - 90_000 } }, rpc: { catch_up_card: (() => choice) as never } });
    await openDeck();
    await waitFor(() => expect(deck().querySelector(".jf-catchup-report")?.textContent).toBe("NextWhich format?"));
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      press("1");
      await waitFor(() => expect(deck().textContent).toContain("Answering “Pick an export format”: 1 · CSV"));
      // The agent wrote again before the reply went out: the question is another one now.
      setThreads([{ ...asked, latestAttentionAt: NOW, updatedAt: NOW }]);
      await act(() => vi.advanceTimersByTimeAsync(9_000));
      expect(slot.rpcCalls.some((call) => call.method === "thread_reply")).toBe(false);
      await waitFor(() => expect(deck().textContent).toContain("changed before your answer went out. Nothing was sent."));
      expect(title()).toBe("Pick an export format");
    } finally {
      vi.useRealTimers();
    }
  });

  it("snoozes from the sheet and opens a thread with o", async () => {
    const slot = await mount();
    await openDeck();
    press("s");
    const custom = await waitFor(() => within(deck()).getByLabelText("Custom snooze time"));
    fireEvent.change(custom, { target: { value: "3d" } });
    fireEvent.submit(custom.closest("form")!);
    await waitFor(() => expect(title()).toBe("Mail templates"));
    expect(slot.rpcCalls.find((call) => call.method === "snooze")?.input).toMatchObject({ threadId: "a", when: "3d", note: null });
    press("o");
    await waitFor(() => expect(slot.navigateCalls).toContainEqual({ method: "toThread", threadId: "c", options: undefined }));
  });

  it("ends with what you did, and Mark all read leaves what needs you", async () => {
    const slot = await mount();
    await openDeck();
    fireEvent.click(within(deck()).getByRole("button", { name: "Mark all read" }));
    expect(deck().textContent).toContain("Mark 2 updates read? The thread that needs you stays.");
    press("Enter");
    await waitFor(() => expect(marks(slot, "threads.markRead").sort()).toEqual(["c", "d"]));
    expect(title()).toBe("Fix billing export");
    // It still waits on an answer, so the button is Later.
    expect(within(deck()).getByRole("button", { name: "Later" })).toBeTruthy();
    press("ArrowRight");
    // One thread is still working, so this isn't the end of it yet.
    await waitFor(() => expect(deck().textContent).toContain("Caught up for now"));
    expect(deck().textContent).not.toContain("You're all caught up");
    expect(deck().textContent).toContain("2 read · 1 left waiting");
    expect(deck().textContent).toContain("“Deploy the worker” is still working; it shows up here when it finishes.");
    expect(marks(slot, "threads.markRead").sort()).toEqual(["a", "c", "d"]);
  });

  it("carries on where you were after a reload, and deals an archive the reload cut short again", async () => {
    await mount();
    await openDeck();
    expect(title()).toBe("Fix billing export");
    press("ArrowLeft");
    await waitFor(() => expect(title()).toBe("Mail templates"));
    // An archive waits out its undo window, which the reload doesn't.
    press("e");
    await waitFor(() => expect(title()).toBe("Release notes"));
    expect(sessionStorage.getItem("jb-flow:catch-up-session")).toContain('"kept"');
    const counted = () => (JSON.parse(localStorage.getItem(COUNTS_KEY)!)[dayOf(Date.now())] as { outcomes: Record<string, number> }).outcomes;
    expect(counted()).toEqual({ kept: 1, archived: 1 });
    cleanup();
    reloadCatchUp();
    await mount();
    await openDeck();
    expect(title()).toBe("Release notes");
    expect(deck().textContent).toContain("Resuming · 2 left");
    // Its card is to handle again, so the archive isn't counted.
    expect(counted()).toEqual({ kept: 1, archived: 0 });
    // The thread was never archived, so its card comes round; the one kept unread doesn't.
    press("ArrowRight");
    await waitFor(() => expect(title()).toBe("Mail templates"));
    press("ArrowRight");
    await waitFor(() => expect(deck().textContent).toContain("2 read · 1 kept unread"));
  });

  it("sends an answer a reload cut short when the deck comes back, and deals the card again once it is too old", async () => {
    const asked = thread("q", "Pick an export format", { isUnread: false, latestAttentionAt: NOW - 90_000 });
    const update = thread("c", "Mail templates", { latestAttentionAt: NOW - 40_000 });
    const decision = {
      ...card(),
      move: { mode: "choice" as const, title: "Which format?", options: [{ n: 1, text: "CSV", recommended: true }, { n: 2, text: "Parquet", recommended: false }] },
      report: null,
    };
    const options = {
      threads: [asked, update],
      state: { awaiting: { q: NOW - 90_000 } },
      rpc: { catch_up_card: ((input: { threadId: string }) => (input.threadId === "q" ? decision : card())) as never },
    };
    const replies = (slot: Awaited<ReturnType<typeof mount>>) => slot.rpcCalls.filter((call) => call.method === "thread_reply").map((call) => call.input);
    await mount(options);
    await openDeck();
    await waitFor(() => expect(deck().querySelector(".jf-catchup-report")?.textContent).toBe("NextWhich format?"));
    press("1");
    await waitFor(() => expect(title()).toBe("Mail templates"));
    // The page goes inside the undo window. What the reload finds is the answer, sealed, with no word that it left.
    window.dispatchEvent(new Event("pagehide"));
    const stored = sessionStorage.getItem("jb-flow:catch-up-session")!;
    expect(JSON.parse(stored).items[0]).toMatchObject({ threadId: "q", outcome: "replied", reply: "1" });
    // Here the request does arrive. A reload drops it, and this window's memory with it, so let it finish first.
    await waitFor(() => expect(JSON.parse(sessionStorage.getItem("jb-flow:catch-up-session")!).items[0].reply).toBeNull());
    cleanup();

    // The thread still waits with nothing new: the answer goes out, and its card stays handled.
    sessionStorage.setItem("jb-flow:catch-up-session", stored);
    reloadCatchUp();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const back = await mount(options);
      await openDeck();
      expect(title()).toBe("Mail templates");
      expect(replies(back)).toEqual([]);
      await act(() => vi.advanceTimersByTimeAsync(2_000));
      expect(replies(back)).toEqual([{ threadId: "q", text: "1" }]);
      expect(deck().textContent).toContain("Your answer to “Pick an export format” went out after the reload: 1");
      await waitFor(() => expect(JSON.parse(sessionStorage.getItem("jb-flow:catch-up-session")!).items[0]).toMatchObject({ outcome: "replied", reply: null }));
      cleanup();

      // The thread is working: the reply left with the page, so nothing is sent twice.
      sessionStorage.setItem("jb-flow:catch-up-session", stored);
      reloadCatchUp();
      const busy = await mount({ ...options, threads: [{ ...asked, status: "active" }, update] });
      await openDeck();
      await act(() => vi.advanceTimersByTimeAsync(2_000));
      expect(replies(busy)).toEqual([]);
      expect(title()).toBe("Mail templates");
      cleanup();

      // Three minutes on, the answer isn't sent unasked: the card comes round again.
      const old = JSON.parse(stored) as { items: { actedAt: number | null }[]; touchedAt: number };
      old.items[0]!.actedAt = Date.now() - 180_000;
      sessionStorage.setItem("jb-flow:catch-up-session", JSON.stringify(old));
      reloadCatchUp();
      const late = await mount({ ...options, threads: [{ ...asked, latestAttentionAt: NOW - 600_000 }, update] });
      await openDeck();
      expect(deck().textContent).toContain("Resuming · 2 left");
      await act(() => vi.advanceTimersByTimeAsync(2_000));
      expect(replies(late)).toEqual([]);
      press("ArrowRight");
      await waitFor(() => expect(title()).toBe("Pick an export format"));
    } finally {
      vi.useRealTimers();
    }
  });

  it("starts a new deck when the stored one is for another workspace or unreadable", async () => {
    sessionStorage.setItem("jb-flow:catch-up-session", "{not json");
    reloadCatchUp();
    await mount();
    await openDeck();
    expect(title()).toBe("Fix billing export");
    expect(deck().textContent).not.toContain("Resuming");
  });

  it("counts the cards you handle in this browser, and an undo takes one back", async () => {
    const yesterday = dayOf(Date.now() - 86_400_000);
    localStorage.setItem(COUNTS_KEY, JSON.stringify({ [yesterday]: { cards: 40, ms: 400_000, outcomes: { done: 40 } } }));
    window.dispatchEvent(new StorageEvent("storage", { key: COUNTS_KEY }));
    await mount();
    await openDeck();
    press("ArrowRight");
    await waitFor(() => expect(title()).toBe("Mail templates"));
    press("ArrowRight");
    await waitFor(() => expect(title()).toBe("Release notes"));
    press("ArrowRight");
    await waitFor(() => expect(deck().textContent).toMatch(/3 cards in \d+ s · Last 7 days: 43 cards, \d+ s a card/));
    const today = () => JSON.parse(localStorage.getItem(COUNTS_KEY)!)[dayOf(Date.now())] as { cards: number; outcomes: Record<string, number> };
    expect(today()).toMatchObject({ cards: 3, outcomes: { later: 1, done: 2 } });
    press("z");
    await waitFor(() => expect(title()).toBe("Release notes"));
    expect(today()).toMatchObject({ cards: 2, outcomes: { later: 1, done: 1 } });
    // Mark all read counts its cards without a time.
    fireEvent.click(within(deck()).getByRole("button", { name: "Mark all read" }));
    press("Enter");
    await waitFor(() => expect(today()).toMatchObject({ cards: 2, outcomes: { later: 1, done: 2 } }));
  });

  it("gives a thread you've read a card while it still waits on you, and Later passes it", async () => {
    const asked = thread("q", "Pick an export format", { isUnread: false, indicator: "none", latestAttentionAt: NOW - 3 * 86_400_000, lastReadAt: NOW - 86_400_000 });
    const update = thread("c", "Mail templates", { latestAttentionAt: NOW - 40_000 });
    const slot = await mount({ threads: [update, asked], state: { awaiting: { q: NOW - 3 * 86_400_000 } } });
    await openDeck();
    expect(title()).toBe("Pick an export format");
    expect(deck().textContent).toContain("1 of 2");
    expect(deck().querySelector(".jf-catchup-tier")!.textContent).toBe("Waiting for your answer");
    expect(deck().textContent).toContain("You've read this · waiting 3d");
    // Mark all read never takes a thread that waits on you.
    fireEvent.click(within(deck()).getByRole("button", { name: "Mark all read" }));
    expect(deck().textContent).toContain("Mark 1 update read? The thread that needs you stays.");
    press("Escape");
    press("ArrowRight");
    await waitFor(() => expect(title()).toBe("Mail templates"));
    expect(deck().textContent).toContain("still waits on you. Back ");
    // It was read already: nothing to mark.
    expect(marks(slot, "threads.markRead")).toEqual([]);
    press("z");
    await waitFor(() => expect(title()).toBe("Pick an export format"));
    expect(marks(slot, "threads.markUnread")).toEqual([]);
    press("ArrowRight");
    await waitFor(() => expect(title()).toBe("Mail templates"));
    press("ArrowRight");
    // A card is left waiting, so this isn't "all caught up".
    await waitFor(() => expect(deck().textContent).toContain("Caught up for now"));
    expect(deck().textContent).toContain("1 read · 1 left waiting");
    // The pass holds for the next deck: only what's new is dealt.
    fireEvent.click(within(deck()).getAllByRole("button", { name: "Close" })[0]!);
    await waitFor(() => expect(document.querySelector(".jf-catchup")).toBeNull());
    // bb has marked the update read by now.
    setThreads([{ ...update, isUnread: false }, asked]);
    act(() => {
      window.dispatchEvent(new CustomEvent(CATCH_UP_EVENT));
    });
    await waitFor(() => expect(deck().textContent).toContain("Nothing new"));
    fireEvent.click(within(deck()).getByRole("button", { name: "Go through the 1 still waiting on you" }));
    await waitFor(() => expect(title()).toBe("Pick an export format"));
    expect(deck().textContent).toContain("1 of 1");
    // New activity ends a pass by itself.
    press("ArrowRight");
    await waitFor(() => expect(deck().textContent).toContain("Caught up for now"));
    setThreads([{ ...update, isUnread: false }, { ...asked, isUnread: true, latestAttentionAt: Date.now() + 1_000 }]);
    await waitFor(() => expect(title()).toBe("Pick an export format"));
    expect(deck().textContent).toContain("2 of 2");
  });

  it("deals a subthread that waits on you, under its parent's name", async () => {
    const parent = thread("p", "Migrate the invoices", { isUnread: false, indicator: "none" });
    const child = thread("k", "Check the totals", { parentThreadId: "p", hasPendingInteraction: true, indicator: "waiting-for-input", status: "active" });
    await mount({ threads: [parent, child] });
    await openDeck();
    expect(title()).toBe("Check the totals");
    expect(deck().textContent).toContain("in Migrate the invoices");
    expect(deck().textContent).toContain("1 of 1");
  });

  it("is one continuous queue: arrivals join at the end on their own", async () => {
    await mount();
    await openDeck();
    expect(deck().textContent).toContain("1 of 3");
    // The worker finishes while you read the first card.
    setThreads(threads.map((item) => (item.id === "b" ? { ...item, status: "idle", latestAttentionAt: NOW } : item)));
    await waitFor(() => expect(deck().textContent).toContain("1 of 4"));
    expect(title()).toBe("Fix billing export");
    expect(within(deck()).queryByRole("button", { name: /new$/ })).toBeNull();
    for (const expected of ["Mail templates", "Release notes", "Deploy the worker"]) {
      press("ArrowRight");
      await waitFor(() => expect(title()).toBe(expected));
    }
    expect(deck().textContent).toContain("4 of 4");
  });

  it("brings back a thread you answered when its agent finishes, not the end screen", async () => {
    const mail = thread("c", "Mail templates", { latestAttentionAt: NOW - 40_000 });
    await mount({ threads: [mail] });
    await openDeck();
    // Sending from the card starts the agent, and bb marks the thread read.
    setThreads([{ ...mail, status: "active", isUnread: false }]);
    await waitFor(() => expect(deck().textContent).toContain("Sent."));
    press("ArrowRight");
    await waitFor(() => expect(deck().textContent).toContain("Caught up for now"));
    expect(deck().textContent).toContain("1 replied");
    expect(deck().textContent).toContain("“Mail templates” is still working; it shows up here when it finishes.");
    const finished = Date.now() + 1_000;
    setThreads([{ ...mail, status: "idle", isUnread: true, latestAttentionAt: finished, updatedAt: finished }]);
    await waitFor(() => expect(title()).toBe("Mail templates"));
    expect(deck().textContent).toContain("2 of 2");
    expect(deck().textContent).not.toContain("Caught up for now");
    // You read the answer and press Done: nothing is working now, so it really is the end.
    vi.spyOn(Date, "now").mockReturnValue(finished + 5_000);
    press("ArrowRight");
    await waitFor(() => expect(deck().textContent).toContain("You're all caught up"));
    expect(deck().textContent).toContain("1 read");
    expect(deck().textContent).not.toContain("still working");
    expect(deck().textContent).not.toContain("of 3");
  });

  it("starts an empty deck as soon as something is unread", async () => {
    const read = thread("r", "Already read", { isUnread: false });
    await mount({ threads: [read] });
    act(() => {
      window.dispatchEvent(new CustomEvent(CATCH_UP_EVENT));
    });
    await waitFor(() => expect(deck().textContent).toContain("Nothing unread"));
    setThreads([{ ...read, isUnread: true, latestAttentionAt: Date.now() }]);
    await waitFor(() => expect(title()).toBe("Already read"));
    expect(deck().textContent).toContain("1 of 1");
  });

  it("covers the selected workspace, with a chip for all of them", async () => {
    setWorkspacesEnabled(true);
    selectWorkspace("ws-billing");
    await mount({
      settings: { workspaces: true },
      workspaces: {
        workspaces: [{ id: "ws-billing", name: "Billing", projectIds: ["p2"], sectionIds: [], pluginIds: [], sectionOrder: [] }],
        threadWorkspaces: {},
      },
    });
    await openDeck();
    expect(title()).toBe("Release notes");
    expect(deck().textContent).toContain("1 of 1");
    fireEvent.click(within(deck()).getByRole("button", { name: "Billing" }));
    await waitFor(() => expect(title()).toBe("Fix billing export"));
    expect(deck().textContent).toContain("1 of 3");
  });

  it.each(["panel", "overlay"] as const)("widens the thread and composer only on the page (%s)", async (slot) => {
    await mount({ slot });
    if (slot === "overlay") await openDeck();
    const chat = await within(deck()).findByTestId("bb-thread-chat");
    const page = chat.closest(".jf-catchup-page");
    expect(chat.dataset.variant).toBe(slot === "panel" ? "full" : "compact");
    expect(chat.dataset.layout).toBe("contained");

    // The SDK stub stops at ThreadChat. Supply BB's two centered columns without
    // data-scroll-attached, which goes away when you scroll up to read.
    chat.innerHTML = `
      <style>[class~="max-w-[760px]"] { max-width: 760px; } ${readFileSync("catch-up.css", "utf8")}</style>
      <div data-page-scroll-viewport><div>
        <div class="mx-auto w-full max-w-[760px]"></div>
        <div data-scroll-footer><div><div class="mx-auto w-full max-w-[760px]"></div></div></div>
      </div></div>`;
    if (page) expect(getComputedStyle(page).maxWidth || "none").toBe("none");
    const widths = Array.from(chat.querySelectorAll(".mx-auto"), (column) => getComputedStyle(column).maxWidth);
    expect(widths).toEqual(slot === "panel" ? ["none", "none"] : ["760px", "760px"]);
  });

  it("runs as the Catch up page, with a badge for the nav entry", async () => {
    await mount({ slot: "panel" });
    await waitFor(() => expect(title()).toBe("Fix billing export"));
    const app = await loadPluginApp(() => import("./app"));
    const panel = app.navPanels.find((item) => item.id === "catch-up")!;
    const Badge = () => <pre data-testid="badge">{JSON.stringify(panel.experimental_useBadge!())}</pre>;
    const badge = renderSlot({ component: Badge }, {}, {
      settings: { catchUp: true },
      rpc: { state_get: () => baseState, workspaces_get: () => ({ workspaces: [], threadWorkspaces: {} }) } as never,
      sidebarThreads: { status: "ready", threads, projects, sections: [] },
      realtimeConnectionState: "connected",
    });
    await waitFor(() =>
      expect(JSON.parse(badge.getByTestId("badge").textContent!)).toEqual({ count: 3, tone: "critical", label: "3 to catch up · 1 waiting on you" }),
    );
  });

  it("says it's off on the page when the setting is off", async () => {
    const slot = await mount({ slot: "panel", settings: { catchUp: false } });
    await waitFor(() => expect(slot.container.textContent).toContain("Catch up is off"));
  });
});
