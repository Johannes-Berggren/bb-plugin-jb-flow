import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type { RenderSlotOptions } from "@get-bb/plugin-sdk/testing/app";
import type { PluginSidebarThread, PluginThreadActionEntry } from "@get-bb/plugin-sdk/app";
import type { FlowState } from "./server";
import type { WorkspaceState } from "./workspaces";
import { selectWorkspace, setWorkspacesEnabled } from "./workspace-client";
import { saveSidebarView, sidebarView, foldStorage } from "./sidebar-view";
import { forgetPaletteQuery } from "./palette";
import { CATCH_UP_EVENT } from "./catch-up-model";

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
    createdAt: NOW - 86_400_000,
    updatedAt: NOW - 3_600_000,
    lastReadAt: null,
    latestAttentionAt: NOW - 3_600_000,
    ...overrides,
  };
}

const projects = [
  { id: "p1", name: "web-app", isPersonal: false, href: "/projects/p1", settingsHref: "/projects/p1/settings" },
  { id: "p2", name: "billing-api", isPersonal: false, href: "/projects/p2", settingsHref: "/projects/p2/settings" },
];

const threads = [
  thread("a", "Fix billing export", { hasPendingInteraction: true }),
  thread("b", "Deploy the worker", { status: "active", projectId: "p2" }),
  thread("c", "Mail templates"),
  thread("e", "Worktree thread", {
    environment: { id: "env1", name: null, branchName: "feat/worktree", path: "/work/acme", isWorktree: true, providerId: null, workspaceDisplayKind: null },
  }),
];

type MountOptions = {
  settings?: Record<string, unknown>;
  state?: Partial<FlowState>;
  workspaces?: WorkspaceState;
  keybindings?: unknown[] | null;
  search?: (args: { query: string }) => unknown;
  threadActions?: RenderSlotOptions["threadActions"];
  rpc?: Record<string, (input: never) => unknown>;
  context?: { threadId?: string | null; projectId?: string | null };
  threads?: PluginSidebarThread[];
  sections?: { id: string; name: string }[];
  files?: (args: { query?: string; environmentId?: string }) => unknown;
  openFilePreview?: () => boolean;
  threadOpen?: (args: unknown) => Promise<unknown>;
  /** More of the thread SDK: archive, markRead, update, … */
  threadsSdk?: Record<string, (args: never) => unknown>;
  /** Split panes: the thread ids in order, and which one has focus. */
  split?: { threadIds: string[]; focused: number };
};

async function mount(options: MountOptions = {}) {
  const app = await loadPluginApp(() => import("./app"));
  const overlay = app.appOverlays.find((item) => item.id === "palette")!;
  const state = { ...baseState, ...options.state };
  return renderSlot(
    overlay,
    {},
    {
      settings: { palette: true, ...options.settings },
      rpc: {
        state_get: () => state,
        workspaces_get: () => options.workspaces ?? { workspaces: [], threadWorkspaces: {} },
        decision_options: () => ({ options: [] }),
        snooze: (input: { threadId: string; until?: number }) => ({ until: input.until ?? NOW, note: null, fromSectionId: null, snoozedAt: NOW }),
        thread_reply: () => ({ ok: true }),
        next_needs_me: () => ({ opened: null }),
        ...options.rpc,
      } as never,
      sidebarThreads: { status: "ready", threads: options.threads ?? threads, projects, sections: (options.sections ?? []) as never },
      context: options.context,
      sidebarSplitLayout: options.split
        ? {
            panes: options.split.threadIds.map((threadId, index) => ({
              paneId: `pane${index + 1}`,
              threadId,
              isFocused: index === options.split!.focused,
              rect: { x: index / options.split!.threadIds.length, y: 0, width: 1 / options.split!.threadIds.length, height: 1 },
            })),
          }
        : undefined,
      threadActions: options.threadActions,
      openUrl: () => true,
      openFilePreview: options.openFilePreview ?? (() => true),
      sdk: {
        subscribe: (() => () => {}) as never,
        system: {
          config: (async () => (options.keybindings === null ? Promise.reject(new Error("offline")) : { keybindings: options.keybindings ?? [{ command: "thread.search", shortcut: { key: "k", mod: true, meta: false, control: false, alt: false, shift: false } }] })) as never,
        },
        threads: {
          search: (async (args: { query: string }) => options.search?.(args) ?? { active: { results: [], total: 0 }, archived: { results: [], total: 0 } }) as never,
          open: (options.threadOpen ?? (async () => ({ delivered: 1 }))) as never,
          ...(options.threadsSdk ?? {}),
        },
        projects: {
          files: (async (args: { query?: string; environmentId?: string }) => options.files?.(args) ?? { files: [], truncated: false }) as never,
        },
      },
      realtimeConnectionState: "connected",
    },
  );
}

/** ⌘K on macOS; returns whether the palette took the key (default prevented). */
const pressSearchKey = (key = "k") => !fireEvent.keyDown(window, { key, code: `Key${key.toUpperCase()}`, metaKey: true });

async function openPalette(slot: Awaited<ReturnType<typeof mount>>) {
  await waitFor(() => expect(pressSearchKey()).toBe(true));
  return slot.findByRole("combobox");
}

const options = (slot: Awaited<ReturnType<typeof mount>>) => slot.getAllByRole("option").map((row) => row.textContent ?? "");

beforeEach(() => {
  vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  localStorage.clear();
});
afterEach(() => {
  cleanup();
  selectWorkspace(null);
  setWorkspacesEnabled(false);
  sessionStorage.clear();
  forgetPaletteQuery();
  vi.restoreAllMocks();
});

describe("palette shortcut", () => {
  it("takes bb's search key only while the setting is on", async () => {
    const off = await mount({ settings: { palette: false } });
    await act(async () => {});
    expect(pressSearchKey()).toBe(false);
    expect(off.queryByRole("combobox")).toBeNull();
    off.unmount();

    const on = await mount();
    const input = await openPalette(on);
    expect(input).toBeTruthy();
    // The same key closes it again.
    expect(pressSearchKey()).toBe(true);
    await waitFor(() => expect(on.queryByRole("combobox")).toBeNull());
  });

  it("stands down while another dialog is open", async () => {
    const slot = await mount();
    await act(async () => {});
    const dialog = document.createElement("div");
    dialog.setAttribute("aria-modal", "true");
    document.body.append(dialog);
    expect(pressSearchKey()).toBe(false);
    dialog.remove();
    await openPalette(slot);
  });

  it("follows a rebound search key and opens from the command", async () => {
    const slot = await mount({
      keybindings: [{ command: "thread.search", shortcut: { key: "j", mod: true, meta: false, control: false, alt: false, shift: false } }],
    });
    await waitFor(() => expect(pressSearchKey("j")).toBe(true));
    expect(await slot.findByRole("combobox")).toBeTruthy();
    fireEvent.keyDown(slot.getByRole("combobox"), { key: "Escape" });
    await waitFor(() => expect(slot.queryByRole("combobox")).toBeNull());
    expect(pressSearchKey("k")).toBe(false);
    act(() => {
      window.dispatchEvent(new CustomEvent("jb-flow:palette"));
    });
    expect(await slot.findByRole("combobox")).toBeTruthy();
  });

  it("assumes ⌘K when bb's config can't be read", async () => {
    const slot = await mount({ keybindings: null });
    await openPalette(slot);
  });
});

describe("palette results", () => {
  it("opens on a triage home; Enter opens and ⌘Enter splits", async () => {
    const slot = await mount();
    await openPalette(slot);
    // The sidebar's groups: Needs me, then Running and Open.
    await waitFor(() => expect(slot.getByRole("group", { name: "Needs me" })).toBeTruthy());
    expect(slot.getByRole("group", { name: "Running" })).toBeTruthy();
    expect(options(slot)[0]).toContain("Fix billing export");
    fireEvent.keyDown(slot.getByRole("combobox"), { key: "Enter" });
    await waitFor(() => expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({ method: "toThread", threadId: "a" }));

    await openPalette(slot);
    fireEvent.keyDown(slot.getByRole("combobox"), { key: "ArrowDown" });
    fireEvent.keyDown(slot.getByRole("combobox"), { key: "Enter", metaKey: true });
    await waitFor(() =>
      expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({ method: "toThread", threadId: "b", options: { split: true } }),
    );
  });

  it("searches titles and messages and offers a new thread from the query", async () => {
    const search = vi.fn(() => ({
      active: {
        total: 1,
        results: [
          {
            matches: [{ text: "update the invoice footer", sourceKind: "user_message", sourceSeq: 3, highlightRanges: [{ start: 11, end: 18 }] }],
            thread: { id: "c", title: "Mail templates", titleFallback: null, projectId: "p1", archivedAt: null, updatedAt: NOW },
          },
        ],
      },
      archived: { total: 0, results: [] },
    }));
    const slot = await mount({ search, context: { projectId: "p1" } });
    const input = await openPalette(slot);
    fireEvent.change(input, { target: { value: "invoice" } });
    expect(await slot.findByRole("group", { name: "Messages" })).toBeTruthy();
    expect(search).toHaveBeenCalledWith(expect.objectContaining({ query: "invoice" }));
    expect(slot.getByText("invoice").tagName).toBe("MARK");
    expect(options(slot).at(-1)).toContain("New thread: “invoice”");
    fireEvent.keyDown(input, { key: "ArrowUp" });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() =>
      expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({
        method: "toCompose",
        options: { projectId: "p1", initialPrompt: "invoice", focusPrompt: true },
      }),
    );
  });

  it("narrows to PRs with # and opens the PR", async () => {
    const pr = { repo: "acme/web-app", number: 42, title: "Speed up exports", url: "https://github.com/acme/web-app/pull/42", state: "open" as const, attention: "checks_failed" as const, base: "main", head: "feat", stackedOn: null, checkedAt: NOW };
    const slot = await mount({ state: { threadPrs: { a: [pr] } } });
    const input = await openPalette(slot);
    // State has loaded once the row shows its PR.
    await waitFor(() => expect(options(slot).join("\n")).toContain("#42"));
    fireEvent.change(input, { target: { value: "#42" } });
    expect(slot.getByRole("button", { name: /Pull requests/ })).toBeTruthy();
    expect((input as HTMLInputElement).value).toBe("42");
    expect(options(slot)[0]).toContain("#42 Speed up exports");
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({ method: "openUrl", url: pr.url }));
  });

  it("switches workspace from @", async () => {
    setWorkspacesEnabled(true);
    const workspaces: WorkspaceState = {
      workspaces: [{ id: "ops", name: "Ops", projectIds: ["p2"], sectionIds: [], pluginIds: [], sectionOrder: [] }],
      threadWorkspaces: {},
    };
    const slot = await mount({ settings: { workspaces: true }, workspaces });
    const input = await openPalette(slot);
    fireEvent.change(input, { target: { value: "@ops" } });
    await waitFor(() => expect(options(slot)[0]).toContain("Switch to Ops"));
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(sessionStorage.getItem("jb-flow-workspace")).toBe("ops"));
    // No thread remembered there yet: a new thread in its first project.
    expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({ method: "toCompose", options: { projectId: "p2" } });
  });
});

describe("palette places", () => {
  const placeThreads = [
    thread("a", "Fix billing export", { sectionId: "prio" }),
    thread("c", "Mail templates"),
    thread("f", "Rename invoices", { sectionId: "ideas" }),
    thread("b", "Deploy the worker", { projectId: "p2", sectionId: "prio" }),
  ];
  const sections = [
    { id: "prio", name: "Priority" },
    { id: "ideas", name: "Ideas" },
  ];

  it("Tab on a project lists its threads by lane and section; Shift+Tab goes back", async () => {
    const slot = await mount({ threads: placeThreads, sections });
    const input = await openPalette(slot);
    fireEvent.change(input, { target: { value: "@web-app" } });
    await waitFor(() => expect(options(slot)[0]).toContain("web-app"));
    expect(options(slot)[0]).toContain("⇥ threads");
    fireEvent.keyDown(input, { key: "Tab" });
    await waitFor(() => expect(slot.getByRole("button", { name: /web-app/ })).toBeTruthy());
    expect((input as HTMLInputElement).placeholder).toBe("Search threads in web-app…");
    expect(slot.getAllByRole("group").map((group) => group.getAttribute("aria-label"))).toEqual(["Priority", "Unfile", "Ideas"]);
    expect(options(slot).join(" ")).not.toContain("Deploy the worker");
    // Typing searches inside the project.
    fireEvent.change(input, { target: { value: "inv" } });
    await waitFor(() => expect(options(slot)).toHaveLength(1));
    expect(options(slot)[0]).toContain("Rename invoices");
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({ method: "toThread", threadId: "f" }));
  });

  it("Enter on a lane lists its threads, across projects", async () => {
    const slot = await mount({ threads: placeThreads, sections });
    const input = await openPalette(slot);
    fireEvent.change(input, { target: { value: "@prio" } });
    await waitFor(() => expect(options(slot)[0]).toContain("Priority"));
    expect(options(slot)[0]).toContain("Lane");
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(slot.getByRole("group", { name: "Priority" })).toBeTruthy());
    expect(options(slot).map((text) => text.split(/web-app|billing-api/)[0])).toEqual(["Fix billing export", "Deploy the worker"]);
    // Shift+Tab, back to the search.
    fireEvent.keyDown(input, { key: "Tab", shiftKey: true });
    await waitFor(() => expect((input as HTMLInputElement).value).toBe("prio"));
  });

  it("completes in: and narrows to the project", async () => {
    const slot = await mount({ threads: placeThreads, sections });
    const input = await openPalette(slot);
    fireEvent.change(input, { target: { value: "in:bil" } });
    await waitFor(() => expect(slot.getByRole("group", { name: "Filter" })).toBeTruthy());
    expect(options(slot)[0]).toContain("in:billing-api");
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect((input as HTMLInputElement).value).toBe("in:billing-api "));
    expect(slot.queryByRole("group", { name: "Filter" })).toBeNull();
    expect(options(slot)).toHaveLength(1);
    expect(options(slot)[0]).toContain("Deploy the worker");
  });

  it("browses the open thread's project from an action", async () => {
    const slot = await mount({ threads: placeThreads, sections, context: { threadId: "c", projectId: "p1" } });
    const input = await openPalette(slot);
    fireEvent.change(input, { target: { value: ">browse" } });
    await waitFor(() => expect(options(slot)[0]).toContain("Browse web-app threads"));
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(slot.getByRole("group", { name: "Ideas" })).toBeTruthy());
  });
});

describe("palette row keys", () => {
  const sdkCalls = () => {
    const calls: [string, unknown][] = [];
    const record = (name: string) => async (args: unknown) => {
      calls.push([name, args]);
      return {};
    };
    return { calls, threadsSdk: { archive: record("archive"), unarchive: record("unarchive"), markRead: record("markRead"), markUnread: record("markUnread"), update: record("update") } };
  };
  const selected = (slot: Awaited<ReturnType<typeof mount>>) => slot.getAllByRole("option").find((row) => row.getAttribute("aria-selected") === "true")?.textContent ?? "";
  const alt = (input: HTMLElement, code: string, key = "Dead") => fireEvent.keyDown(input, { key, code, altKey: true });

  it("⌥E archives the selected thread, keeps the palette open and selects the next row", async () => {
    const { calls, threadsSdk } = sdkCalls();
    const slot = await mount({ threadsSdk });
    const input = await openPalette(slot);
    expect(selected(slot)).toContain("Fix billing export");
    expect(document.querySelector(".jf-palette-footer-keys")?.textContent).toContain("⌥E archive");
    const second = options(slot)[1]!;
    expect(alt(input, "KeyE")).toBe(false);
    await waitFor(() => expect(calls).toEqual([["archive", { threadId: "a" }]]));
    expect(slot.getByRole("combobox")).toBeTruthy();
    expect(selected(slot)).toContain(second);
    expect(slot.inspection.navigateCalls).toEqual([]);
  });

  it("won't archive a pinned thread with a key", async () => {
    const { calls, threadsSdk } = sdkCalls();
    const slot = await mount({ threadsSdk, threads: [thread("p", "Pinned work", { isPinned: true, hasPendingInteraction: true }), ...threads] });
    const input = await openPalette(slot);
    await waitFor(() => expect(selected(slot)).toContain("Pinned work"));
    alt(input, "KeyE");
    await act(async () => {});
    expect(calls).toEqual([]);
    expect(selected(slot)).toContain("Pinned work");
  });

  it("⌥S lists snooze times; picking one snoozes and returns to the list on the next row", async () => {
    const snooze = vi.fn((input: { threadId: string; until?: number }) => ({ until: input.until ?? NOW, note: null, fromSectionId: null, snoozedAt: NOW }));
    const slot = await mount({ rpc: { snooze } as never });
    const input = await openPalette(slot);
    const second = options(slot)[1]!;
    alt(input, "KeyS", "ß");
    await waitFor(() => expect((input as HTMLInputElement).value).toBe("snooze "));
    expect(slot.getByRole("button", { name: /Fix billing export/ })).toBeTruthy();
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(snooze).toHaveBeenCalledWith(expect.objectContaining({ threadId: "a" })));
    await waitFor(() => expect(slot.queryByRole("button", { name: /Fix billing export/ })).toBeNull());
    expect(slot.getByRole("combobox")).toBeTruthy();
    expect(selected(slot)).toContain(second);
  });

  it("⌥U toggles read and ⌥1 moves to the Priority lane", async () => {
    const { calls, threadsSdk } = sdkCalls();
    const slot = await mount({ threadsSdk, sections: [{ id: "prio", name: "Priority" }] });
    const input = await openPalette(slot);
    alt(input, "KeyU");
    alt(input, "Digit1", "¡");
    await waitFor(() =>
      expect(calls).toEqual([
        ["markUnread", { threadId: "a" }],
        ["update", { threadId: "a", sectionId: "prio" }],
      ]),
    );
    // A thread's own actions show the key.
    fireEvent.keyDown(input, { key: "Tab" });
    await waitFor(() => expect(options(slot).find((text) => text.startsWith("Move to Priority"))).toContain("⌥1"));
    // There, ⌥ keys do nothing.
    alt(input, "KeyE");
    await act(async () => {});
    expect(calls.map(([name]) => name)).not.toContain("archive");
  });

  it("an ⌥ key that types a character still types it", async () => {
    const { calls, threadsSdk } = sdkCalls();
    const slot = await mount({ threadsSdk, sections: [{ id: "prio", name: "Priority" }] });
    const input = await openPalette(slot);
    expect(alt(input, "Digit2", "@")).toBe(true);
    await act(async () => {});
    expect(calls).toEqual([]);
  });
});

describe("palette thread actions", () => {
  const archive = vi.fn();
  const hostActions = (): readonly PluginThreadActionEntry[] => [
    { key: "bb--core/archive", pluginId: "bb--core", group: "manage", action: { label: "Archive", icon: "Archive", run: async () => archive() } },
    { key: "test-plugin/workspace", pluginId: "test-plugin", group: "organize", action: { label: "Workspace", icon: "Layers", run: async () => {} } },
  ];

  it("snoozes from typed text with Tab, then steps back with Escape", async () => {
    const slot = await mount({ threadActions: hostActions });
    const input = await openPalette(slot);
    fireEvent.keyDown(input, { key: "Tab" });
    expect(await slot.findByRole("button", { name: /Fix billing export/ })).toBeTruthy();
    // Our own thread action isn't listed twice.
    expect(options(slot).some((text) => text.includes("Workspace"))).toBe(false);
    fireEvent.change(input, { target: { value: "tomorrow" } });
    expect(options(slot)[0]).toMatch(/^Snooze until /);
    fireEvent.keyDown(input, { key: "Escape" });
    expect(slot.queryByRole("button", { name: /Fix billing export/ })).toBeNull();
    expect((input as HTMLInputElement).value).toBe("");
    fireEvent.keyDown(input, { key: "Tab" });
    fireEvent.change(input, { target: { value: "tomorrow" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(slot.inspection.rpcCalls.some((call) => call.method === "snooze")).toBe(true));
    expect(slot.inspection.rpcCalls.find((call) => call.method === "snooze")?.input).toMatchObject({ threadId: "a", when: "tomorrow" });
  });

  it("sets a due date from typed text, and adds to Focus, with Now on", async () => {
    const slot = await mount({
      settings: { nowQueue: true, focusLimit: 7 },
      rpc: { due_set: () => ({ ok: true }), focus_set: () => ({ focused: true }) },
    });
    const input = await openPalette(slot);
    fireEvent.keyDown(input, { key: "Tab" });
    await slot.findByRole("button", { name: /Fix billing export/ });
    fireEvent.change(input, { target: { value: "due tomorrow" } });
    expect(options(slot)[0]).toMatch(/^Set due date: due tomorrow/);
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(slot.inspection.rpcCalls.some((call) => call.method === "due_set")).toBe(true));
    const end = new Date();
    end.setDate(end.getDate() + 1);
    end.setHours(23, 59, 59, 999);
    expect(slot.inspection.rpcCalls.find((call) => call.method === "due_set")?.input).toMatchObject({ threadId: "a", at: end.getTime() });
  });

  it("Add to Focus runs from the thread's actions", async () => {
    const slot = await mount({ settings: { nowQueue: true, focusLimit: 7 }, rpc: { focus_set: () => ({ focused: true }) } });
    const input = await openPalette(slot);
    fireEvent.keyDown(input, { key: "Tab" });
    await slot.findByRole("button", { name: /Fix billing export/ });
    fireEvent.change(input, { target: { value: "Add to Focus" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(slot.inspection.rpcCalls.find((call) => call.method === "focus_set")?.input).toEqual({ threadId: "a", focused: true }));
  });

  it("at the Focus limit, Add to Focus changes nothing", async () => {
    // The thread's tag proves this mount's state has arrived before Enter is pressed.
    const slot = await mount({
      settings: { nowQueue: true, focusLimit: 1 },
      state: { focused: { other: NOW }, tags: { a: ["acme-tag"] } },
      rpc: { focus_set: () => ({ focused: true }) },
    });
    const input = await openPalette(slot);
    fireEvent.keyDown(input, { key: "Tab" });
    await slot.findByRole("button", { name: /Fix billing export/ });
    await waitFor(() => expect(options(slot).some((text) => text.includes("acme-tag"))).toBe(true));
    fireEvent.change(input, { target: { value: "Add to Focus" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(slot.inspection.rpcCalls.some((call) => call.method === "focus_set")).toBe(false);
  });

  it("offers no Focus or due date actions with Now off", async () => {
    const slot = await mount({ settings: { nowQueue: false } });
    const input = await openPalette(slot);
    fireEvent.keyDown(input, { key: "Tab" });
    await slot.findByRole("button", { name: /Fix billing export/ });
    expect(options(slot).some((text) => /Focus|^Due:/.test(text))).toBe(false);
    fireEvent.change(input, { target: { value: "due tomorrow" } });
    expect(slot.queryByRole("option", { name: /Set due date/ })).toBeNull();
  });

  it("answers a numbered decision and runs bb's own actions", async () => {
    const slot = await mount({
      threadActions: hostActions,
      rpc: { decision_options: () => ({ options: [{ n: 1, text: "Ship it", recommended: true }, { n: 2, text: "Wait", recommended: false }] }) },
    });
    let input = await openPalette(slot);
    fireEvent.keyDown(input, { key: "Tab" });
    fireEvent.change(input, { target: { value: "reply" } });
    await waitFor(() => expect(options(slot)[0]).toContain("Reply 1: Ship it"));
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(slot.inspection.rpcCalls.find((call) => call.method === "thread_reply")?.input).toEqual({ threadId: "a", text: "1" }));

    input = await openPalette(slot);
    fireEvent.keyDown(input, { key: "Tab" });
    fireEvent.change(input, { target: { value: "archive" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(archive).toHaveBeenCalled());
  });

  it("shows the sidebar's filters as chips; a chip toggles its is: word", async () => {
    const slot = await mount({ state: { promised: { c: NOW - 3 * 3_600_000 } } });
    const input = (await openPalette(slot)) as HTMLInputElement;
    const filters = await slot.findByRole("toolbar", { name: "Filters" });
    const stalled = await within(filters).findByRole("button", { name: /Stalled\s*1/ });
    // Only filters with something in them.
    expect(within(filters).queryByRole("button", { name: /Autopilot/ })).toBeNull();
    fireEvent.click(stalled);
    expect(input.value).toBe("is:stalled ");
    expect(stalled.getAttribute("aria-pressed")).toBe("true");
    expect(options(slot).map((row) => row.split("\n")[0])).toEqual([expect.stringContaining("Mail templates")]);
    fireEvent.click(within(slot.getByRole("toolbar", { name: "Filters" })).getByRole("button", { name: /Stalled/ }));
    expect(input.value).toBe("");
  });

  it("rows give the sidebar's reason", async () => {
    const slot = await mount();
    await openPalette(slot);
    await waitFor(() => expect(options(slot)[0]).toContain("Waiting for your answer"));
  });

  it("uses the selected workspace’s grouping and sort, including a flat list sorted by creation", async () => {
    const items = [
      thread("older", "Older thread", { createdAt: NOW - 4000, updatedAt: NOW }),
      thread("newer", "Newer thread", { createdAt: NOW - 2000, updatedAt: NOW - 1000 }),
    ];
    saveSidebarView(null, { group: "projects", sort: "created" });
    const slot = await mount({ threads: items });
    await openPalette(slot);
    const project = await slot.findByRole("group", { name: "web-app" });
    const titles = (root: HTMLElement) => within(root).getAllByRole("option").map((row) => row.textContent);
    const newestFirst = [expect.stringContaining("Newer thread"), expect.stringContaining("Older thread")];
    expect(titles(project)).toEqual(newestFirst);

    act(() => saveSidebarView(null, { group: "flat", sort: "created" }));
    expect(titles(await slot.findByRole("group", { name: "Date created" }))).toEqual(newestFirst);
    act(() => saveSidebarView(null, { group: "flat", sort: "updated" }));
    expect(titles(await slot.findByRole("group", { name: "Last updated" }))[0]).toContain("Older thread");
  });

  it("isolates workspace overrides, reads old preferences and ignores invalid values", () => {
    localStorage.setItem("jb-flow:sidebar-view", "projects");
    localStorage.setItem('jb-flow:sidebar-view:"a"', "last-updated");
    expect(sidebarView("a")).toEqual({ group: "flat", sort: "updated" });
    expect(foldStorage("a", "flat")).toBe('jb-flow:collapsed:["a","last-updated"]');
    saveSidebarView("b", { group: "triage", sort: "created" });
    expect(sidebarView("b")).toEqual({ group: "triage", sort: "created" });
    expect(sidebarView(null)).toEqual({ group: "projects" });
    expect(sidebarView("a").group).toBe("flat");
    localStorage.setItem('jb-flow:sidebar-view:"b"', '{"group":"invalid","sort":1}');
    expect(sidebarView("b")).toEqual({ group: "triage" });
  });

  it("shares the workspace choice for the session when storage is unavailable", () => {
    const blocked = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("Storage disabled"); });
    try {
      saveSidebarView("private", { group: "projects", sort: "created" });
      expect(sidebarView("private")).toEqual({ group: "projects", sort: "created" });
    } finally {
      blocked.mockRestore();
      saveSidebarView("private", { group: "triage" });
    }
  });

  it("a group folded in the sidebar is one row that opens its threads; an open one lists them", async () => {
    const quiet = { updatedAt: NOW - 5 * 3_600_000, latestAttentionAt: NOW - 5 * 3_600_000 };
    const finished = [...threads, thread("old", "Ship the exports", quiet)];
    const state = { replies: { old: { hash: "old", at: NOW, complete: true } } };
    const slot = await mount({ threads: finished, state });
    await openPalette(slot);
    const folded = await slot.findByRole("group", { name: "Collapsed groups" });
    const done = within(folded).getByRole("option", { name: /Done/ });
    expect(done.textContent).toContain("1");
    fireEvent.click(done);
    await waitFor(() => expect(options(slot)).toEqual([expect.stringContaining("Ship the exports")]));
    expect(slot.getByRole("button", { name: /Done/ })).toBeTruthy();
    slot.unmount();

    // Open in the sidebar: open here too.
    localStorage.setItem("jb-flow:collapsed", JSON.stringify({ done: false }));
    const again = await mount({ threads: finished, state });
    await openPalette(again);
    const group = await again.findByRole("group", { name: "Done" });
    expect(within(group).getAllByRole("option").map((row) => row.textContent)).toEqual([expect.stringContaining("Ship the exports")]);
  });

  it("acts on the focused split pane, not the route's first pane", async () => {
    const slot = await mount({
      // The route keeps the first pane's thread; you're working in the second.
      context: { threadId: "a", projectId: "p1" },
      split: { threadIds: ["a", "c"], focused: 1 },
    });
    const input = await openPalette(slot);
    fireEvent.change(input, { target: { value: "archive this thread" } });
    await waitFor(() => expect(options(slot)[0]).toContain("Archive this thread and open the next"));
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() =>
      expect(slot.inspection.rpcCalls.find((call) => call.method === "next_needs_me")?.input).toEqual({ archiveThreadId: "c", workspaceId: null }),
    );
  });

  it("answers a go-list step with go and its number", async () => {
    const slot = await mount({
      rpc: { decision_options: () => ({ mode: "go", options: [{ n: 1, text: "Ship it", recommended: true }, { n: 2, text: "Tidy the docs", recommended: false }] }) },
    });
    const input = await openPalette(slot);
    fireEvent.keyDown(input, { key: "Tab" });
    fireEvent.change(input, { target: { value: "reply" } });
    await waitFor(() => expect(options(slot)[0]).toContain("Reply 1: Ship it"));
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(slot.inspection.rpcCalls.find((call) => call.method === "thread_reply")?.input).toEqual({ threadId: "a", text: "go 1" }));
  });
});

describe("palette scopes and memory", () => {
  it("searches the open thread's checkout with / and previews a file", async () => {
    const files = vi.fn(() => ({ files: [{ name: "palette.tsx", path: "src/palette.tsx" }, { name: "README.md", path: "README.md" }], truncated: false }));
    const slot = await mount({ context: { threadId: "e", projectId: "p1" }, files });
    const input = await openPalette(slot);
    fireEvent.change(input, { target: { value: "/" } });
    expect(slot.getByRole("button", { name: /Files/ })).toBeTruthy();
    expect(slot.getByText("Type to search this thread's files")).toBeTruthy();
    fireEvent.change(input, { target: { value: "pal" } });
    await waitFor(() => expect(files).toHaveBeenLastCalledWith(expect.objectContaining({ query: "pal", environmentId: "env1", projectId: "p1" })));
    await waitFor(() => expect(options(slot)[0]).toContain("palette.tsx"));
    expect(options(slot)[0]).toContain("src");
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() =>
      expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({
        method: "experimental_openFilePreview",
        options: { target: { kind: "workspace", environmentId: "env1", path: "src/palette.tsx" } },
      }),
    );
  });

  it("opens a file in the thread's panel when the overlay can't preview it", async () => {
    const open = vi.fn(async () => ({ delivered: 1 }));
    const slot = await mount({
      context: { threadId: "e", projectId: "p1" },
      files: () => ({ files: [{ name: "README.md", path: "README.md" }], truncated: false }),
      openFilePreview: () => false,
      threadOpen: open,
    });
    const input = await openPalette(slot);
    fireEvent.change(input, { target: { value: "/" } });
    fireEvent.change(input, { target: { value: "read" } });
    await waitFor(() => expect(options(slot)[0]).toContain("README.md"));
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(open).toHaveBeenCalledWith({ threadId: "e", file: { source: "workspace", path: "README.md", lineNumber: null } }));
  });

  it("explains the files scope without an open thread", async () => {
    const slot = await mount();
    const input = await openPalette(slot);
    fireEvent.change(input, { target: { value: "/" } });
    expect(slot.getByText("Open a thread to search its checkout's files")).toBeTruthy();
  });

  it("caps a long group with Show all, which lists the rest", async () => {
    const many = Array.from({ length: 10 }, (_, index) => thread(`t${index}`, `Task ${index}`));
    const slot = await mount({ threads: many });
    const input = await openPalette(slot);
    fireEvent.change(input, { target: { value: "task" } });
    expect(options(slot).filter((text) => text.startsWith("Task"))).toHaveLength(8);
    fireEvent.keyDown(input, { key: "ArrowUp" });
    fireEvent.keyDown(input, { key: "ArrowUp" });
    expect(slot.getByRole("option", { selected: true }).textContent).toContain("Show all 10 threads");
    fireEvent.keyDown(input, { key: "Enter" });
    expect(slot.getByRole("button", { name: /Threads & messages/ })).toBeTruthy();
    expect(options(slot).filter((text) => text.startsWith("Task"))).toHaveLength(10);
  });

  it("keeps a closed query for a quick reopen, but not after running something", async () => {
    const slot = await mount();
    let input = await openPalette(slot);
    fireEvent.change(input, { target: { value: "deploy" } });
    fireEvent.keyDown(input, { key: "Escape" });
    await waitFor(() => expect(slot.queryByRole("combobox")).toBeNull());
    input = await openPalette(slot);
    expect((input as HTMLInputElement).value).toBe("deploy");
    expect(options(slot)[0]).toContain("Deploy the worker");
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({ method: "toThread", threadId: "b" }));
    input = await openPalette(slot);
    expect((input as HTMLInputElement).value).toBe("");
  });
});

describe("palette keyboard", () => {
  it("focuses the search field on open, even when something grabs focus first", async () => {
    const slot = await mount();
    const input = await openPalette(slot);
    // What the compact drawer does: focus its own panel after the palette mounted.
    (input.closest("[role=dialog]") as HTMLElement | null)?.focus();
    await waitFor(() => expect(document.activeElement).toBe(input));
  });

  it("arrow keys and Enter work when focus is elsewhere in the palette, and typing goes to the search field", async () => {
    const slot = await mount();
    const input = await openPalette(slot);
    await waitFor(() => expect(document.activeElement).toBe(input));
    const list = slot.getByRole("listbox", { name: "Results" });
    list.tabIndex = -1;
    list.focus();
    fireEvent.keyDown(list, { key: "ArrowDown" });
    fireEvent.keyDown(list, { key: "Enter" });
    await waitFor(() => expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({ method: "toThread", threadId: "b" }));

    const again = await openPalette(slot);
    await waitFor(() => expect(document.activeElement).toBe(again));
    const results = slot.getByRole("listbox", { name: "Results" });
    results.tabIndex = -1;
    results.focus();
    fireEvent.keyDown(results, { key: "w" });
    expect(document.activeElement).toBe(again);
  });
});

describe("palette preview", () => {
  it("previews the selected thread beside the results on wide windows", async () => {
    // Last in this file: the media-query store caches the stub.
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query === "(min-width: 1100px)",
      media: query,
      onchange: null,
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
      dispatchEvent: () => false,
    }));
    const preview = vi.fn((input: { threadId: string }) => ({
      goal: input.threadId === "a" ? "Ship the export fix" : "Roll out the worker",
      done: "",
      next: "Review the diff",
      blocked: "",
      latest: "",
      prompts: 3,
    }));
    const slot = await mount({ rpc: { thread_preview: preview as never } });
    const input = await openPalette(slot);
    const pane = await slot.findByRole("complementary", { name: "Preview" });
    expect(await within(pane).findByText("Ship the export fix")).toBeTruthy();
    expect(within(pane).getByText(/3 prompts/)).toBeTruthy();
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(await within(pane).findByText("Roll out the worker")).toBeTruthy();
    // The pane shows the branch, so rows leave it out unless the query matched it.
    const worktreeRow = () => options(slot).find((row) => row.includes("Worktree thread")) ?? "";
    expect(worktreeRow()).not.toContain("feat/worktree");
    fireEvent.change(input, { target: { value: "feat" } });
    await waitFor(() => expect(worktreeRow()).toContain("feat/worktree"));
    // Not a thread: tips instead.
    fireEvent.change(input, { target: { value: ">" } });
    expect(await within(pane).findByText("Tips")).toBeTruthy();
    vi.unstubAllGlobals();
  });

  it("offers Catch up with the unread count while it's on, and opens it", async () => {
    const unread = [
      thread("a", "Fix billing export", { hasPendingInteraction: true, isUnread: true }),
      thread("c", "Mail templates", { isUnread: true }),
    ];
    const off = await mount({ threads: unread });
    let input = await openPalette(off);
    fireEvent.change(input, { target: { value: "catch up" } });
    expect(options(off).some((row) => row.includes("Catch up on unread threads"))).toBe(false);
    cleanup();

    const slot = await mount({ threads: unread, settings: { catchUp: true } });
    input = await openPalette(slot);
    fireEvent.change(input, { target: { value: "catch up" } });
    const row = await waitFor(() => {
      const found = slot.getAllByRole("option").find((option) => option.textContent?.includes("Catch up on unread threads"));
      expect(found).toBeTruthy();
      return found!;
    });
    expect(row.textContent).toContain("2 to catch up · 1 waiting on you");
    const opened = vi.fn();
    window.addEventListener(CATCH_UP_EVENT, opened);
    fireEvent.click(row);
    await waitFor(() => expect(opened).toHaveBeenCalledTimes(1));
    window.removeEventListener(CATCH_UP_EVENT, opened);
  });
});
