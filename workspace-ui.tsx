import { useCallback, useEffect, useMemo, useRef, useState, type WheelEvent as ReactWheelEvent } from "react";
import {
  experimental_useSidebarNavigation as useSidebarNavigation,
  experimental_SidebarNavigationIcon as SidebarNavigationIcon,
  experimental_useSidebarNavigationSplit as useNavigationSplit,
  experimental_useSidebarThreads as useSidebarThreads,
  useBbContext,
  useBbNavigate,
  useSdk,
  useSettings,
  type ExperimentalSidebarNavigationItem,
  type ExperimentalSidebarNavigationProps,
} from "@get-bb/plugin-sdk/app";
import {
  inWorkspace,
  pluginInWorkspace,
  workspaceForThread,
  nextWorkspaceColor,
  WORKSPACE_COLORS,
  type Workspace,
} from "./workspaces";
import {
  useWorkspaces,
  useSelectedWorkspace,
  selectWorkspace,
  setWorkspacesEnabled,
  switchWorkspace,
  rememberWorkspaceThread,
} from "./workspace-client";
import { CATCH_UP_EVENT } from "./catch-up-model";
import { needsYouNow, nowQueue, sidebarNowThread, type NowFlow } from "./now-model";
import { forest } from "./subthreads";
import { Button } from "./components/ui/button";
import { Input } from "./components/ui/input";
import { Checkbox } from "./components/ui/checkbox";
import { Icon } from "./components/ui/icon";
import {
  Dialog,
  DialogTrigger,
  DialogContent,
  DialogTitle,
  DialogDescription,
} from "./components/ui/dialog";
import { WORKSPACE_AMBIENT_EVENT, WORKSPACE_BAR_EVENT } from "./workspace-topbar";
import { PaneStrip } from "./pane-strip";
import { PALETTE_EVENT } from "./palette";
import { createSwipeTracker, swipeTarget, workspaceTabOrder, type SwipeTab } from "./workspace-swipe";
import "./workspaces.css";

const isCatchUpPanel = (item: ExperimentalSidebarNavigationItem) =>
  item.action.kind === "open-plugin-panel" && item.action.pluginId === "jb-flow" && item.action.panelId === "catch-up";
const isConductorPanel = (item: ExperimentalSidebarNavigationItem) =>
  item.action.kind === "open-plugin-panel" && item.action.pluginId === "jb-flow" && item.action.panelId === "conductor";

function NavItem({
  item,
  projectId,
}: {
  item: ExperimentalSidebarNavigationItem;
  projectId: string | undefined;
}) {
  const { actions, activeItemId } = useSidebarNavigation();
  const split = useNavigationSplit(item.id);
  const navigate = useBbNavigate();
  return (
    <button
      type="button"
      className="jf-workspace-tool"
      disabled={item.isDisabled || item.isLoading}
      aria-current={activeItemId === item.id ? "page" : undefined}
      aria-label={
        item.badge ? `${item.label}: ${item.badge.label}` : item.label
      }
      aria-keyshortcuts={item.shortcut?.ariaKeyShortcuts}
      {...split.splitProps}
      onClick={(event) => {
        if (
          item.action.kind === "new-thread" &&
          projectId &&
          !event.metaKey &&
          !event.ctrlKey
        )
          navigate.toCompose({ projectId, focusPrompt: true });
        else
          actions.activate(item.id, {
            target: event.metaKey || event.ctrlKey ? "split" : "current",
          });
      }}
    >
      <SidebarNavigationIcon icon={item.icon} className="size-4" />
      <span>{item.label}</span>
      {item.badge && (
        <span className="jf-workspace-badge" title={item.badge.label} data-tone={item.badge.tone ?? "neutral"}>
          {item.badge.count !== undefined ? (item.badge.count > 99 ? "99+" : item.badge.count) : (item.badge.text ?? "●")}
        </span>
      )}
    </button>
  );
}

type SnoozeInfo = { snoozes?: Record<string, unknown>; snoozedSectionId?: string | null };

/** The bar and all workspace filtering only run with the Workspaces setting on. */
export function WorkspaceTopBar({ flow = null }: { flow?: (NowFlow & SnoozeInfo) | null }) {
  const { values, isLoading } = useSettings();
  const enabled = values?.workspaces === true;
  useEffect(() => {
    if (!isLoading) setWorkspacesEnabled(enabled);
  }, [enabled, isLoading]);
  return enabled ? <WorkspaceTopBarInner flow={values?.nowQueue === true ? flow : null} snoozeInfo={values?.countSnoozedInTabs === true ? null : flow} showTotals={values?.tabBadgeTotals !== false} search={values?.palette === true} catchUpOn={values?.catchUp === true} /> : null;
}

function WorkspaceTopBarInner({
  flow,
  snoozeInfo,
  showTotals,
  search,
  catchUpOn,
}: {
  flow: (NowFlow & SnoozeInfo) | null;
  snoozeInfo: SnoozeInfo | null;
  /** The thread count beside each tab's name; the waiting-on-you count shows either way. */
  showTotals: boolean;
  /** A button that opens the JB Flow palette: the way in where there's no keyboard. */
  search: boolean;
  /** The Catch up setting: a tab's waiting-on-you count then opens its deck. */
  catchUpOn: boolean;
}) {
  const { state, ready, error, refresh } = useWorkspaces();
  const selected = useSelectedWorkspace();
  const { threads, projects } = useSidebarThreads();
  const context = useBbContext();
  const navigate = useBbNavigate();
  const tabsRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    window.dispatchEvent(
      new CustomEvent(WORKSPACE_BAR_EVENT, { detail: true }),
    );
    return () => {
      window.dispatchEvent(
        new CustomEvent(WORKSPACE_BAR_EVENT, { detail: false }),
      );
    };
  }, []);
  useEffect(() => {
    const tabs = tabsRef.current;
    if (!tabs) return;
    const revealSelected = () =>
      tabs
        .querySelector<HTMLElement>('[aria-selected="true"]')
        ?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    revealSelected();
    const observer = new ResizeObserver(revealSelected);
    observer.observe(tabs);
    return () => observer.disconnect();
  }, [selected, ready]);
  const active = state.workspaces.find(
    (workspace) => workspace.id === selected,
  );
  useEffect(() => {
    if (ready && selected && selected !== "unassigned" && !active)
      selectWorkspace(null);
  }, [ready, selected, active]);
  const ambientColor = active?.color ?? null;
  useEffect(() => {
    window.dispatchEvent(new CustomEvent(WORKSPACE_AMBIENT_EVENT, { detail: ambientColor }));
    return () => {
      window.dispatchEvent(new CustomEvent(WORKSPACE_AMBIENT_EVENT, { detail: null }));
    };
  }, [ambientColor]);
  const choose = (id: string | null) =>
    switchWorkspace(id, { state, threads, projects, currentThreadId: context.threadId, navigate });
  // Each tab's counts, worked out once per change to the threads or the plugin state
  // rather than on every render (a route change re-renders the bar).
  const summary = useMemo(() => {
    const cache = new Map<string | null, { total: number; attention: number; needsYou: number }>();
    return (id: string | null) => {
      let counts = cache.get(id);
      if (!counts) {
        counts = tabSummary(id);
        cache.set(id, counts);
      }
      return counts;
    };
    // tabSummary reads exactly these.
  }, [threads, state, snoozeInfo, flow]);
  function tabSummary(id: string | null) {
    const scoped = threads.filter(
      (thread) => inWorkspace(thread, id, state, threads) && !thread.isArchived && !thread.isHidden,
    );
    // Rows as the Triage list draws them, each with its subthreads. A subthread
    // goes with its row: a snoozed row parks everything under it, a pinned one
    // keeps it out of Now.
    const { rows, members } = forest(scoped);
    // A snoozed thread is parked until it wakes, so it isn't counted (unless a setting says so).
    const awake = (row: (typeof rows)[number]) =>
      snoozeInfo?.snoozes?.[row.id] === undefined &&
      !(snoozeInfo?.snoozedSectionId != null && row.sectionId === snoozeInfo.snoozedSectionId);
    const visible = rows.filter(awake);
    const counted = members.filter(({ row }) => awake(row));
    // Each thread counts on its own, subthreads included, as the Triage list's chips do.
    const attention = counted.filter(
      ({ thread }) =>
        thread.hasPendingInteraction ||
        thread.indicator === "waiting-for-input" ||
        thread.indicator === "unread-error" ||
        (thread.isUnread && thread.status === "idle"),
    ).length;
    // Counted with the sidebar's own queue, so a tab's number matches its Now list.
    const now = Date.now();
    const needsYou = flow
      ? needsYouNow(
          nowQueue(
            counted
              .filter(({ row }) => !row.isPinned)
              .map(({ thread, row }) => sidebarNowThread(thread, flow.snoozedSectionId != null && row.sectionId === flow.snoozedSectionId)),
            flow,
            { now },
          ).now,
          now,
        )
      : 0;
    return { total: visible.length, attention, needsYou };
  }
  // Until the first workspace exists, All and No workspace would show the same
  // threads; the bar shows only the way to create one.
  const tabs =
    ready && state.workspaces.length === 0
      ? []
      : [
          ...state.workspaces.map((workspace) => ({
            id: workspace.id as string | null,
            name: workspace.name,
            color: workspace.color,
          })),
          { id: null, name: "All", color: undefined },
          { id: "unassigned", name: NO_WORKSPACE, color: undefined },
        ];
  return (
    <header
      className="jf-workspace-topbar"
      aria-label="Workspace navigation"
      title="Workspaces group projects, threads, sections and tools. All keeps everything within reach."
    >
      <div
        role="tablist"
        aria-label="Workspaces"
        className="jf-workspace-tabs"
        ref={tabsRef}
        onKeyDown={(event) => {
          if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key))
            return;
          const buttons = Array.from(
            event.currentTarget.querySelectorAll<HTMLButtonElement>(
              '[role="tab"]',
            ),
          );
          const index = buttons.indexOf(
            document.activeElement as HTMLButtonElement,
          );
          const next =
            event.key === "Home"
              ? 0
              : event.key === "End"
                ? buttons.length - 1
                : (index +
                    (event.key === "ArrowRight" ? 1 : -1) +
                    buttons.length) %
                  buttons.length;
          event.preventDefault();
          buttons[next]?.focus();
        }}
      >
        {tabs.map((tab) => {
          const counts = summary(tab.id);
          const description = `${counts.total} thread${counts.total === 1 ? "" : "s"} · ${counts.attention} ${counts.attention === 1 ? "needs" : "need"} attention`;
          const nowText = counts.needsYou > 0 ? ` · ${counts.needsYou} waiting on you now` : "";
          return (
            <button
              type="button"
              role="tab"
              aria-label={tab.name}
              aria-description={`${description}${nowText}`}
              title={`${tab.name}: ${description}${nowText}`}
              aria-selected={selected === tab.id}
              tabIndex={selected === tab.id ? 0 : -1}
              key={tab.id ?? "all"}
              className={
                tab.id === null ? "jf-workspace-global-tab" : undefined
              }
              data-jf-color={tab.color}
              onClick={(event) => {
                // The count of what waits on you opens that workspace's Catch up deck.
                const deck = catchUpOn && (event.target as Element).closest("[data-jf-catch-up]") !== null;
                // On the Catch up page the deck follows the tab; anywhere else the tab opens as usual, with the deck over it.
                if (deck && document.querySelector('.jf-catchup[data-variant="page"]')) selectWorkspace(tab.id);
                else choose(tab.id);
                if (deck) window.dispatchEvent(new CustomEvent(CATCH_UP_EVENT));
              }}
            >
              {tab.color ? <i className="jf-workspace-color-dot" aria-hidden="true" /> : null}
              {tab.name}
              {showTotals ? (
                <span className="jf-workspace-tab-count" aria-hidden="true">
                  {ready ? counts.total : "—"}
                </span>
              ) : null}
              {counts.needsYou > 0 ? (
                <span
                  className="jf-workspace-needs-you"
                  aria-hidden="true"
                  {...(catchUpOn ? { "data-jf-catch-up": "", title: `${counts.needsYou} waiting on you now. Click to ${counts.needsYou === 1 ? "open it" : "go through them"} in Catch up` } : {})}
                >
                  {counts.needsYou}
                </span>
              ) : counts.attention > 0 ? (
                <i className="jf-workspace-attention" aria-hidden="true" />
              ) : null}
            </button>
          );
        })}
      </div>
      {search ? (
        <button
          type="button"
          className="jf-workspace-manage"
          aria-label="Search"
          title="Search threads, messages, PRs and places"
          onClick={() => window.dispatchEvent(new CustomEvent(PALETTE_EVENT))}
        >
          <Icon name="Search" className="size-4" />
        </button>
      ) : null}
      {ready && state.workspaces.length === 0 ? (
        <WorkspaceManager mode="first" />
      ) : (
        <>
          <WorkspaceManager mode="new" />
          <WorkspaceManager mode="manage" />
        </>
      )}
      {error && (
        <button
          type="button"
          className="jf-workspace-retry"
          onClick={() => void refresh()}
        >
          Retry workspaces
        </button>
      )}
      <PaneStrip state={state} threads={threads} />
    </header>
  );
}

// --- switching transition --------------------------------------------------------

const SLIDE_PX = 28;
const reducedMotion = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/**
 * The part of the sidebar that holds both the navigation (tools, Catch up) and
 * the thread list, so they move as one when the workspace changes. Falls back
 * to the list itself when that block can't be found or isn't sidebar-sized.
 */
export function sidebarBlock(list: HTMLElement): HTMLElement {
  const navigation = document.querySelector(".jf-workspaces");
  if (!navigation) return list;
  for (let node = list.parentElement; node && node !== document.body; node = node.parentElement) {
    if (node.contains(navigation)) return node.getBoundingClientRect().width < window.innerWidth * 0.6 ? node : list;
  }
  return list;
}

/** Slides the sidebar out towards where the swipe goes, and stays hidden until `slideIn`. */
function slideOut(block: HTMLElement, direction: 1 | -1): Promise<void> {
  if (reducedMotion() || !block.animate) return Promise.resolve();
  const out = block.animate(
    [{ transform: "none", opacity: 1 }, { transform: `translateX(${-direction * SLIDE_PX}px)`, opacity: 0 }],
    { duration: 110, easing: "cubic-bezier(0.4, 0, 1, 1)", fill: "forwards" },
  );
  // Never leave the sidebar hidden, even if the new workspace's list doesn't redraw.
  setTimeout(() => out.cancel(), 600);
  return out.finished.then(() => undefined, () => undefined);
}

/** Slides the new workspace's sidebar in from the side it came from. */
export function slideIn(block: HTMLElement, direction: 1 | -1) {
  block.getAnimations?.().forEach((animation) => animation.cancel());
  if (reducedMotion() || !block.animate) return;
  block.animate(
    [{ transform: `translateX(${direction * SLIDE_PX}px)`, opacity: 0 }, { transform: "none", opacity: 1 }],
    { duration: 200, easing: "cubic-bezier(0.2, 0.8, 0.2, 1)" },
  );
}

/** Which way the tabs moved: 1 when the new tab sits to the right of the old one. */
export function tabDirection(workspaces: readonly { id: string }[], from: SwipeTab, to: SwipeTab): 1 | -1 {
  const order = workspaceTabOrder(workspaces);
  return order.indexOf(to) >= order.indexOf(from) ? 1 : -1;
}

/**
 * A wheel handler for the sidebar: a two-finger swipe left or right moves to
 * the next or previous workspace tab, like Spaces in Arc. The sidebar slides
 * out first, so the switch happens while it's hidden.
 */
export function useWorkspaceSwipe() {
  const { values } = useSettings();
  const { state, ready } = useWorkspaces();
  const selected = useSelectedWorkspace();
  const { threads, projects } = useSidebarThreads();
  const context = useBbContext();
  const navigate = useBbNavigate();
  const track = useMemo(() => createSwipeTracker(), []);
  return useCallback(
    (event: ReactWheelEvent<HTMLElement>) => {
      if (values?.workspaces !== true || values?.workspaceSwipe !== true || !ready || state.workspaces.length === 0) return;
      const direction = track(event);
      if (direction === 0) return;
      const target = swipeTarget(workspaceTabOrder(state.workspaces), selected, direction);
      if (target === undefined) return;
      void slideOut(sidebarBlock(event.currentTarget), direction).then(() =>
        switchWorkspace(target, { state, threads, projects, currentThreadId: context.threadId, navigate }),
      );
    },
    [values?.workspaces, values?.workspaceSwipe, ready, state, selected, threads, projects, context.threadId, navigate, track],
  );
}

/** With Workspaces off, BB's own navigation renders unchanged. */
export function WorkspaceNavigation(props: ExperimentalSidebarNavigationProps) {
  const { values } = useSettings();
  if (values?.workspaces !== true) {
    const Original = props.experimental_Original;
    return <Original />;
  }
  return <WorkspaceNavigationInner {...props} />;
}

function WorkspaceNavigationInner(
  _props: ExperimentalSidebarNavigationProps,
) {
  const { state, ready, error, refresh } = useWorkspaces();
  const selected = useSelectedWorkspace();
  const { items, actions } = useSidebarNavigation();
  const { projects } = useSidebarThreads();
  const catchUpOn = useSettings().values?.catchUp === true;
  const [more, setMore] = useState(false);
  const active = state.workspaces.find(
    (workspace) => workspace.id === selected,
  );
  const projectId = active?.projectIds.find((id) =>
    projects.some((project) => project.id === id),
  );
  const scoped = items.filter(
    (item) =>
      pluginInWorkspace(item.pluginId, selected, state) &&
      // bb's own rail still lists the panel (a panel can't hide itself); this list can.
      (catchUpOn || !isCatchUpPanel(item)) &&
      // The conductor comes to you (Catch up, Now, Done for you); its page waits under More tools.
      !isConductorPanel(item),
  );
  return (
    <div className="jf-workspaces">
      {error && (
        <p role="alert" className="jf-workspace-error">
          Couldn’t load workspaces.{" "}
          <button type="button" onClick={() => void refresh()}>
            Retry
          </button>
        </p>
      )}
      {!ready && !error && <p role="status">Loading workspaces…</p>}
      <div className="jf-workspace-tools">
        {scoped
          .filter((item) => item.isVisible)
          .map((item) => (
            <NavItem key={item.id} item={item} projectId={projectId} />
          ))}
      </div>
      <div className="jf-workspace-footer">
        <button
          type="button"
          onClick={() => setMore(!more)}
          aria-expanded={more}
        >
          More tools
        </button>
        <button
          type="button"
          onClick={() => actions.openCustomize()}
          aria-label="Customise navigation"
        >
          <Icon name="MoreHorizontal" className="size-4" />
        </button>
      </div>
      {more && (
        <div className="jf-workspace-tools" aria-label="All other tools">
          {items
            .filter((item) => !scoped.includes(item) || !item.isVisible)
            .map((item) => (
              <NavItem key={item.id} item={item} projectId={projectId} />
            ))}
        </div>
      )}
    </div>
  );
}

export function WorkspaceRouteBridge() {
  const { state, ready } = useWorkspaces();
  const selected = useSelectedWorkspace();
  const { threadId } = useBbContext();
  const { threads } = useSidebarThreads();
  const previous = useRef<{ id: string; owner: string | null } | null>(null);
  useEffect(() => {
    if (!ready || !threadId) return;
    const thread = threads.find((thread) => thread.id === threadId);
    if (!thread) return;
    const owner = workspaceForThread(thread, state, threads);
    if (previous.current?.id === threadId && previous.current.owner === owner)
      return;
    previous.current = { id: threadId, owner };
    if (!inWorkspace(thread, selected, state, threads))
      selectWorkspace(owner ?? "unassigned");
    rememberWorkspaceThread(owner, threadId);
    rememberWorkspaceThread(null, threadId);
  }, [ready, threadId, threads, state, selected]);
  return null;
}

/** Shown for threads and tools outside every workspace (id "unassigned"). */
export const NO_WORKSPACE = "No workspace";

/**
 * "first": no workspaces yet, a labelled call to action. "new": a + that opens
 * the dialog on a blank workspace. "manage": the settings gear.
 */
function WorkspaceManager({ mode }: { mode: "first" | "new" | "manage" }) {
  return (
    <Dialog>
      <DialogTrigger asChild>
        {mode === "first" ? (
          <button
            type="button"
            className="jf-workspace-first"
            title="Workspaces group projects, threads, sections and tools into tabs"
          >
            <Icon name="Plus" className="size-4" /> Create your first workspace
          </button>
        ) : mode === "new" ? (
          <button
            type="button"
            className="jf-workspace-manage"
            aria-label="New workspace"
            title="New workspace"
          >
            <Icon name="Plus" className="size-4" />
          </button>
        ) : (
          <button
            type="button"
            className="jf-workspace-manage"
            aria-label="Manage workspaces"
            title="Manage workspaces"
          >
            <Icon name="Settings" className="size-4" />
          </button>
        )}
      </DialogTrigger>
      <DialogContent className="jf-workspace-dialog">
        <div className="jf-workspace-dialog-heading">
          <DialogTitle>Workspaces</DialogTitle>
          <DialogDescription>
            A workspace is a tab of related projects. Pick its projects, and its
            threads, sections and tools follow.
          </DialogDescription>
        </div>
        <WorkspaceSettings startNew={mode !== "manage"} />
      </DialogContent>
    </Dialog>
  );
}

type MembershipField = "projectIds" | "sectionIds" | "pluginIds" | "mcpConnectionIds";
/** A new workspace starts with a color of its own, which the form lets you change or clear. */
const emptyWorkspace = (existing: readonly Workspace[]): Workspace => ({
  id: "",
  name: "",
  projectIds: [],
  sectionIds: [],
  pluginIds: [],
  sectionOrder: [],
  color: nextWorkspaceColor(existing),
});

export function WorkspaceSettings({ startNew = false }: { startNew?: boolean } = {}) {
  const { state, ready, error, rpc, refresh } = useWorkspaces();
  const selected = useSelectedWorkspace();
  const { projects, sections } = useSidebarThreads();
  const { items } = useSidebarNavigation();
  const sdk = useSdk();
  const [catalog, setCatalog] = useState<Array<{ id: string; name: string }>>(
    [],
  );
  useEffect(() => {
    let mounted = true;
    void sdk.plugins.list().then(
      (result) => {
        if (mounted)
          setCatalog(
            result.plugins
              .filter((plugin) => plugin.enabled && plugin.id !== "jb-flow")
              .map((plugin) => ({
                id: plugin.id,
                name: plugin.name ?? plugin.id,
              })),
          );
      },
      () => undefined,
    );
    return () => {
      mounted = false;
    };
  }, [sdk]);
  const [editing, setEditing] = useState<Workspace | null>(() => (startNew ? emptyWorkspace(state.workspaces) : null));
  const [viewedId, setViewedId] = useState(selected);
  // Nothing to manage yet: open straight on a new workspace.
  useEffect(() => {
    if (ready && state.workspaces.length === 0 && editing === null) setEditing(emptyWorkspace(state.workspaces));
  }, [ready, state.workspaces.length, editing]);
  const { values } = useSettings();
  const showMcp = values?.workspaces === true && values.workspaceMcp === true;
  const [tab, setField] = useState<MembershipField>("projectIds");
  const field = tab === "mcpConnectionIds" && !showMcp ? "projectIds" : tab;
  const [mcp, setMcp] = useState<{
    error: string | null;
    connections: Array<{ id: string; name: string; slug: string; unavailable: string | null }>;
  } | null>(null);
  const [retry, setRetry] = useState(0);
  const lastRetry = useRef(0);
  useEffect(() => {
    if (field !== "mcpConnectionIds") return;
    let mounted = true;
    setMcp(null);
    const reconcile = retry !== lastRetry.current;
    lastRetry.current = retry;
    void rpc.call("workspace_mcp", { retry: reconcile }).then(
      (result) => { if (mounted) setMcp(result); },
      () => { if (mounted) setMcp({ error: "Couldn’t load MCP connections.", connections: [] }); },
    );
    return () => { mounted = false; };
  }, [field, rpc, retry]);
  const [query, setQuery] = useState("");
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const active =
    editing ??
    state.workspaces.find((workspace) => workspace.id === viewedId) ??
    state.workspaces[0];
  const plugins = [
    ...new Map([
      ...items
        .filter((item) => item.pluginId && item.pluginId !== "jb-flow")
        .map(
          (item) =>
            [item.pluginId!, { id: item.pluginId!, name: item.label }] as const,
        ),
      ...catalog.map((plugin) => [plugin.id, plugin] as const),
    ]).values(),
  ];
  const connections = mcp?.connections ?? [];
  const missing = (active?.mcpConnectionIds ?? []).filter(id => !connections.some(c => c.id === id));
  const groups = [
    {
      field: "projectIds",
      title: "Projects",
      entries: projects,
      hint: "Projects and their threads belong to one workspace.",
    },
    {
      field: "sectionIds",
      title: "Sections",
      entries: sections,
      hint: "Sections and their threads belong to one workspace.",
    },
    {
      field: "pluginIds",
      title: "Tools",
      entries: plugins,
      hint: "Tools can belong to several workspaces. Tools in no workspace are shared everywhere.",
    },
    ...(showMcp ? [{
      field: "mcpConnectionIds",
      title: "MCP",
      entries: [...connections, ...missing.map(id => ({ id, name: id, slug: "", unavailable: "Unavailable" }))],
      hint: "Choose connections for this workspace’s threads. In BB’s MCP settings, use a global connection that’s off by default and has no project overrides.",
    } as const] : []),
  ] as const;
  const selectedIds = active?.[field] ?? [];
  const group = groups.find((group) => group.field === field)!;
  const entries = group.entries.filter((entry) =>
    entry.name.toLowerCase().includes(query.toLowerCase()) ||
      ("slug" in entry && entry.slug.toLowerCase().includes(query.toLowerCase())),
  );
  function edit(workspace: Workspace) {
    setViewedId(workspace.id);
    setEditing({ ...workspace });
    setMessage(null);
    setConfirmRemove(false);
    setQuery("");
  }
  async function run(work: () => Promise<unknown>) {
    setBusy(true);
    setMessage(null);
    try {
      await work();
      await refresh();
      setEditing(null);
      setConfirmRemove(false);
    } catch (cause) {
      setMessage(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }
  if (!ready) return <p role="status">{error ?? "Loading workspaces…"}</p>;
  return (
    <div className="jf-workspace-settings" aria-busy={busy}>
      <nav className="jf-workspace-list" aria-label="Workspace settings">
        <span className="jf-workspace-list-label">Your workspaces</span>
        {state.workspaces.map((workspace) => (
          <button
            type="button"
            key={workspace.id}
            disabled={busy}
            aria-label={`Edit ${workspace.name}`}
            aria-current={active?.id === workspace.id ? "true" : undefined}
            onClick={() => edit(workspace)}
          >
            <span className="jf-workspace-monogram" data-jf-color={workspace.color}>
              {workspace.name.slice(0, 1).toUpperCase()}
            </span>
            <span>{workspace.name}</span>
          </button>
        ))}
        <button
          type="button"
          className="jf-workspace-create"
          disabled={busy}
          onClick={() => edit(emptyWorkspace(state.workspaces))}
        >
          <Icon name="Plus" className="size-4" /> New workspace
        </button>
      </nav>
      {active ? (
        <form
          className="jf-workspace-editor"
          onSubmit={(event) => {
            event.preventDefault();
            void run(async () => {
              const saved = await rpc.call("workspace_save", {
                ...active,
                id: active.id || null,
              });
              setViewedId(saved.id);
              if (field === "mcpConnectionIds") {
                const result = await rpc.call("workspace_mcp", { retry: false });
                setMcp(result);
              }
            });
          }}
        >
          <div className="jf-workspace-editor-heading">
            <label htmlFor="jf-workspace-name">Workspace name</label>
            <Input
              id="jf-workspace-name"
              required
              maxLength={60}
              value={active.name}
              disabled={busy}
              placeholder="e.g. Client work"
              onChange={(event) =>
                setEditing({ ...active, name: event.target.value })
              }
            />
            <label className="jf-membership-row">
              <Checkbox
                checked={active.groupByProject === true}
                disabled={busy}
                onCheckedChange={(checked) =>
                  setEditing({ ...active, groupByProject: checked === true })
                }
              />
              <span>Group threads by project</span>
            </label>
            <div className="jf-workspace-colors" role="radiogroup" aria-label="Workspace color">
              <span className="jf-workspace-colors-label">Color</span>
              {([undefined, ...WORKSPACE_COLORS] as const).map((color) => (
                <button
                  type="button"
                  role="radio"
                  key={color ?? "none"}
                  className="jf-workspace-swatch"
                  data-jf-color={color}
                  aria-checked={active.color === color}
                  aria-label={color ? color[0]!.toUpperCase() + color.slice(1) : "No color"}
                  title={color ? color[0]!.toUpperCase() + color.slice(1) : "No color"}
                  disabled={busy}
                  onClick={() => setEditing({ ...active, color })}
                />
              ))}
            </div>
          </div>
          <div
            className="jf-membership-tabs"
            role="group"
            aria-label="Workspace content"
          >
            {groups.map((group) => (
              <button
                type="button"
                key={group.field}
                aria-pressed={field === group.field}
                onClick={() => {
                  setField(group.field);
                  setQuery("");
                }}
              >
                {group.title}
                <span>{active[group.field]?.length ?? 0}</span>
              </button>
            ))}
          </div>
          <div className="jf-membership-body">
            <p className="jf-membership-hint">{group.hint}</p>
            {field === "mcpConnectionIds" && (
              <div className="jf-mcp-status">
                {!mcp ? <span role="status">Loading MCP connections…</span> :
                  mcp.error ? <span role="alert">{mcp.error}</span> :
                  <span>Manual thread overrides take priority. Check provider connections separately.</span>}
                <Button size="sm" type="button" variant="ghost" disabled={!mcp || busy} onClick={() => setRetry(n => n + 1)}>
                  {mcp?.error ? "Retry" : "Refresh"}
                </Button>
              </div>
            )}
            <div className="jf-membership-search">
              <Icon name="Search" className="size-4" />
              <Input
                aria-label={`Search ${group.title.toLowerCase()}`}
                placeholder={`Search ${group.title.toLowerCase()}…`}
                value={query}
                onChange={(event) => setQuery(event.target.value)}
              />
            </div>
            <div
              className="jf-membership-list"
              role="group"
              aria-label={group.title}
            >
              {entries.map((entry) => {
                const owner =
                  field !== "pluginIds" && field !== "mcpConnectionIds"
                    ? state.workspaces.find(
                        (workspace) =>
                          workspace.id !== active.id &&
                          workspace[field].includes(entry.id),
                      )
                    : undefined;
                const connection = field === "mcpConnectionIds" ? connections.find(c => c.id === entry.id) : null;
                const selected = selectedIds.includes(entry.id);
                const reason = field === "mcpConnectionIds" ? (connection ? connection.unavailable : "Unavailable") : null;
                return (
                  <label className="jf-membership-row" key={entry.id}>
                    <Checkbox
                      checked={selected}
                      disabled={busy || (!!reason && !selected) || (field === "mcpConnectionIds" && !mcp)}
                      onCheckedChange={() =>
                        setEditing({
                          ...active,
                          [field]: selected
                            ? selectedIds.filter((id) => id !== entry.id)
                            : [...selectedIds, entry.id],
                        })
                      }
                    />
                    <span>{entry.name}{connection && connection.slug !== entry.name ? ` · ${connection.slug}` : ""}</span>
                    {reason && <small>{reason}</small>}
                    {owner && (
                      <small
                        title={`Selecting this moves it from ${owner.name}`}
                      >
                        {owner.name}
                      </small>
                    )}
                  </label>
                );
              })}
              {entries.length === 0 && (field !== "mcpConnectionIds" || (mcp && !mcp.error)) && (
                <p className="jf-membership-empty">
                  {query
                    ? "No matches found."
                    : field === "mcpConnectionIds" ? "Add a connection in BB → Settings → MCP connections, then refresh."
                    : `No ${group.title.toLowerCase()} yet.`}
                </p>
              )}
            </div>
          </div>
          {message && (
            <p role="alert" className="jf-workspace-error">
              {message}
            </p>
          )}
          <div className="jf-workspace-editor-footer">
            {active.id && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="jf-workspace-remove"
                disabled={busy}
                onClick={() => setConfirmRemove(!confirmRemove)}
              >
                Remove workspace
              </Button>
            )}
            <div className="jf-workspace-save-actions">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={busy || !editing}
                onClick={() => {
                  setEditing(null);
                  setMessage(null);
                  setConfirmRemove(false);
                }}
              >
                Cancel
              </Button>
              <Button
                type="submit"
                size="sm"
                disabled={busy || !editing || !active.name.trim()}
              >
                {busy ? "Saving…" : "Save workspace"}
              </Button>
            </div>
          </div>
          {confirmRemove && (
            <div className="jf-workspace-remove-confirm">
              <p>
                Remove {active.name}? Your threads, projects and sections will
                be kept.
              </p>
              <Button
                type="button"
                variant="destructive"
                size="sm"
                disabled={busy}
                onClick={() =>
                  void run(() =>
                    rpc.call("workspace_remove", { id: active.id }),
                  )
                }
              >
                Confirm removal
              </Button>
            </div>
          )}
        </form>
      ) : (
        <div className="jf-workspace-empty">
          <Icon name="Layers" className="size-6" />
          <p>Create a workspace to organise your work.</p>
        </div>
      )}
    </div>
  );
}
