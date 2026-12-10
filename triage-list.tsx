// The Triage thread list: the sidebar that replaces bb's own when its setting is on.
import { toast } from "sonner";
import { useWorkspaces, useSelectedWorkspace, switchWorkspace } from "./workspace-client";
import { useWorkspaceSwipe, sidebarBlock, slideIn, tabDirection } from "./workspace-ui";
import { inWorkspace, workspaceForThread } from "./workspaces";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { PointerEvent as ReactPointerEvent, ReactNode } from "react";
import { experimental_useSidebarThreads as useSidebarThreads, useBbNavigate, useSdk, useSettings } from "@get-bb/plugin-sdk/app";
import type { PluginSidebarThread, PluginThreadListProps } from "@get-bb/plugin-sdk/app";
import { useBranchPrs } from "./branch-pr";
import { useSidebarThreadActions } from "./thread-actions";
import { useNow } from "./ui-extras";
import { descendants, foldKey, pruneFolds, subthreadRows } from "./subthreads";
import { resolveLanes, sectionNames } from "./lanes";
import { needsMe } from "./needs-me";
import { focusLimitOf, type NowEntry } from "./now-model";
import { useConductorBriefs } from "./conductor-client";
import { SMART, threadHost, triageForest, triageGroups, triageQueue, triageReason, triageSets, type TriageFilter } from "./triage-model";
import { ContextMenuItem, ContextMenuSeparator, ContextMenuSub, ContextMenuSubContent, ContextMenuSubTrigger } from "@/components/ui/context-menu";
import { Glyph } from "@/components/ui/glyph";
import type { GlyphName } from "@/components/ui/glyph";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import { tone } from "./tone";
import { useFlowState, errorText } from "./flow-state";
import { SnoozeDialog, TagDialog, RenameDialog, SectionNameDialog, ConfirmDialog, DueDialog, FocusLimitDialog } from "./dialogs";
import { Group, ThreadRow, GroupHeader, machineLabel } from "./thread-row";
import { ACTIVE_DROP, DROP_ATTR, DragContext, useThreadDrag, SECTION_ATTR, sectionKey, mergeOrder, useSectionDrag } from "./drag";
import { MissingLanesHint } from "./settings-panels";
/** Sent by "Nudge" on a stalled thread. */
const NUDGE =
  "You said you'd report back, but this thread went idle and nothing is running. Check the current state now, then continue or tell me what's blocking.";
/** One shared empty map while Now is off, so rows don't see a new one each render. */
const NO_ENTRIES: ReadonlyMap<string, NowEntry> = new Map();
const NO_TAGS: readonly string[] = [];

const COLLAPSE_KEY = "jb-flow:collapsed";
const VIEW_KEY = "jb-flow:sidebar-view";
type SidebarView = "triage" | "last-updated";

function useCollapsed(defaults: Record<string, boolean>) {
  const [stored, setStored] = useState<Record<string, boolean>>(() => {
    try {
      return JSON.parse(localStorage.getItem(COLLAPSE_KEY) ?? "{}") as Record<
        string,
        boolean
      >;
    } catch {
      return {};
    }
  });
  const isCollapsed = (id: string) => stored[id] ?? defaults[id] ?? false;
  const toggle = (id: string) =>
    setStored((current) => {
      const next = {
        ...current,
        [id]: !(current[id] ?? defaults[id] ?? false),
      };
      localStorage.setItem(COLLAPSE_KEY, JSON.stringify(next));
      return next;
    });
  /** Forgets subthread folds for threads that are gone, so the store doesn't grow with every fold. */
  const pruneFoldsOf = useCallback((exists: (threadId: string) => boolean) =>
    setStored((current) => {
      const next = pruneFolds(current, exists);
      if (next === null) return current;
      localStorage.setItem(COLLAPSE_KEY, JSON.stringify(next));
      return next;
    }), []);
  return { isCollapsed, toggle, pruneFoldsOf };
}

function FilterChip({ hint, active, onClick, glyph, tone: glyphTone, label, count }: {
  hint: string;
  active: boolean;
  onClick: () => void;
  glyph: GlyphName;
  tone: string;
  label: string;
  count: number;
}) {
  return (
    <button
      type="button"
      title={hint}
      aria-pressed={active}
      onClick={onClick}
      // Lights up while threads wait on you.
      data-jf-needs={glyphTone === tone("needs") && count > 0 ? "" : undefined}
      className="jf-filter-chip"
    >
      <Glyph name={glyph} className={cn("size-3", glyphTone)} />
      <span className="jf-filter-label">{label}</span>
      <span className="jf-filter-count tabular-nums">{count}</span>
    </button>
  );
}

export function TriageThreadList({
  activeThreadId,
  onNavigate,
}: PluginThreadListProps) {
  const { threads: allThreads, projects, sections: hostSections, status } = useSidebarThreads();
  const { state: workspaceState, ready: workspaceReady, rpc: workspaceRpc, refresh: refreshWorkspaces } = useWorkspaces();
  const selectedWorkspace = useSelectedWorkspace();
  const workspace = workspaceState.workspaces.find((item) => item.id === selectedWorkspace);
  const threads = useMemo(() => allThreads.filter((thread) => inWorkspace(thread, selectedWorkspace, workspaceState, allThreads)), [allThreads, selectedWorkspace, workspaceState]);
  const { rpc, state } = useFlowState();
  // BB saves a section rename but doesn't refresh the sidebar's section list
  // until reload. Show the new name meanwhile; drop it once BB's name changes.
  const [renamed, setRenamed] = useState<Record<string, { from: string; to: string }>>({});
  const sections = useMemo(
    () =>
      hostSections.map((section) => {
        const rename = renamed[section.id];
        return rename && rename.from === section.name ? { ...section, name: rename.to } : section;
      }),
    [hostSections, renamed],
  );
  const now = useNow();
  const [renameTarget, setRenameTarget] = useState<PluginSidebarThread | null>(
    null,
  );
  const [tagFilter, setTagFilter] = useState<string | null>(null);
  const [snoozeTarget, setSnoozeTarget] = useState<string | null>(null);
  const [tagTarget, setTagTarget] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});

  const projectById = useMemo(
    () => new Map(projects.map((project) => [project.id, project])),
    [projects],
  );
  const lanes = useMemo(() => resolveLanes(sections, state?.laneSections), [sections, sectionNames(sections), state?.laneSections]);
  const otherSections = useMemo(() => {
    const laneIds = new Set(lanes.map((lane) => lane.sectionId));
    return sections.filter(
      (section) =>
        !laneIds.has(section.id) && section.id !== state?.snoozedSectionId &&
        (selectedWorkspace === null || workspace?.sectionIds.includes(section.id) || threads.some((thread) => !thread.isArchived && !thread.isHidden && thread.sectionId === section.id)),
    );
  }, [sections, lanes, state?.snoozedSectionId, selectedWorkspace, workspaceState, workspace, threads]);
  const tags = useMemo(() => state?.tags ?? {}, [state]);
  const knownTags = useMemo(
    () => [...new Set(Object.entries(tags).filter(([id]) => threads.some((thread) => thread.id === id)).flatMap(([, values]) => values))].sort(),
    [tags, threads],
  );

  const filterPanelId = useId();
  const [view, setView] = useState<SidebarView>(() => {
    try {
      return localStorage.getItem(VIEW_KEY) === "last-updated" ? "last-updated" : "triage";
    } catch {
      return "triage";
    }
  });
  const lastUpdated = view === "last-updated";
  const [smart, setSmart] = useState<TriageFilter | null>(null);
  useEffect(() => { setTagFilter(null); setSmart(null); setExpanded({}); }, [selectedWorkspace]);
  const machines = state?.machines;
  const rowMachine = (thread: PluginSidebarThread) => {
    const hostId = threadHost(thread, machines);
    return machines?.hosts.find((host) => host.id === hostId)?.name ?? null;
  };
  const [sectionDialog, setSectionDialog] = useState<{ mode: "create" | "rename"; id?: string; name: string; threadId?: string } | null>(null);
  const [confirm, setConfirm] = useState<{ title: string; body: string; label: string; run: () => Promise<unknown> } | null>(null);
  const sdk = useSdk();
  const actions = useSidebarThreadActions();
  const onDrop = useCallback(
    (threadId: string, sectionId: string | null) => {
      void sdk.threads.update({ threadId, sectionId });
    },
    [sdk],
  );
  const drag = useThreadDrag(onDrop);
  const navigate = useBbNavigate();
  const listSettings = useSettings().values;
  const swipeOn = listSettings?.workspaceSwipe === true;
  const workspacesOn = listSettings?.workspaces === true;
  const onSwipe = useWorkspaceSwipe();
  const listRef = useRef<HTMLElement>(null);
  const switchView = (next: SidebarView) => {
    if (next === view) return;
    if (listRef.current) listRef.current.scrollTop = 0;
    setView(next);
    try {
      localStorage.setItem(VIEW_KEY, next);
    } catch {
      // Switching still works when the browser blocks persistent storage.
    }
  };
  // Whatever switched the workspace (a swipe or a tab click), slide the new one in.
  const shownWorkspace = useRef(selectedWorkspace);
  useLayoutEffect(() => {
    const before = shownWorkspace.current;
    shownWorkspace.current = selectedWorkspace;
    if (!listRef.current || !swipeOn) return;
    // A list that remounts mid-swipe never sees the change: don't leave the sidebar hidden.
    if (before === selectedWorkspace) return void sidebarBlock(listRef.current).getAnimations?.().forEach((animation) => animation.cancel());
    slideIn(sidebarBlock(listRef.current), tabDirection(workspaceState.workspaces, before, selectedWorkspace));
  }, [selectedWorkspace]);

  // Lanes and your own sections share one order, so any section can sit anywhere.
  const sectionKeys = useMemo(
    () =>
      mergeOrder(workspace?.sectionOrder.length ? workspace.sectionOrder : state?.sectionOrder ?? [], [
        ...lanes.map((lane) => sectionKey(lane.sectionId)),
        ...otherSections.map((section) => section.id),
      ]),
    [lanes, otherSections, state?.sectionOrder, workspace?.sectionOrder],
  );

  const saveOrder = (keys: string[]) => void (workspace
    ? workspaceRpc.call("workspace_save", { ...workspace, sectionOrder: keys }).then(refreshWorkspaces)
    : rpc.call("section_order_set", { order: keys }));
  const moveSection = (key: string, delta: -1 | 1) => {
    const keys = [...sectionKeys];
    const from = keys.indexOf(key);
    const to = from + delta;
    if (from === -1 || to < 0 || to >= keys.length) return;
    [keys[from], keys[to]] = [keys[to]!, keys[from]!];
    saveOrder(keys);
  };
  const sectionDrag = useSectionDrag(
    useCallback(
      (key: string, target: string, after: boolean) => {
        const keys = sectionKeys.filter((candidate) => candidate !== key);
        const index = keys.indexOf(target);
        if (index === -1) return;
        keys.splice(after ? index + 1 : index, 0, key);
        saveOrder(keys);
      },
      [sectionKeys, rpc],
    ),
  );

  const sectionMenu = (group: Group) => {
    const section = group.section;
    if (!section) return undefined;
    const ids = group.threads.map((thread) => thread.id);
    const key = sectionKey(section.id);
    const index = sectionKeys.indexOf(key);
    // The section's project, if set and still there: new threads start in it.
    const projectId = state?.sectionProjects[key];
    const project = projectId ? projectById.get(projectId) : undefined;
    const setProject = (next: string | null) => void rpc.call("section_project_set", { section: key, projectId: next });
    return (
      <>
        <ContextMenuItem
          onSelect={() =>
            actions.openNewThread({
              ...(section.id ? { sectionId: section.id } : {}),
              ...(project ? { projectId: project.id } : workspace?.projectIds[0] ? { projectId: workspace.projectIds[0] } : {}),
              focusPrompt: true,
            })
          }
        >
          <Icon name="Plus" className="size-4" />
          <span className="truncate">{project ? `New thread in ${project.name}` : "New thread here"}</span>
        </ContextMenuItem>
        <ContextMenuSub>
          <ContextMenuSubTrigger>
            <Icon name="Folder" className="size-4" /> Project for new threads
          </ContextMenuSubTrigger>
          <ContextMenuSubContent className="max-h-80 w-56 overflow-y-auto">
            <ContextMenuItem onSelect={() => setProject(null)}>
              <span className="flex-1">Whatever is selected</span>
              {!project ? <Icon name="Check" className="size-4" /> : null}
            </ContextMenuItem>
            <ContextMenuSeparator />
            {projects.map((candidate) => (
              <ContextMenuItem key={candidate.id} onSelect={() => setProject(candidate.id)}>
                <span className="flex-1 truncate">{candidate.name}</span>
                {project?.id === candidate.id ? <Icon name="Check" className="size-4" /> : null}
              </ContextMenuItem>
            ))}
          </ContextMenuSubContent>
        </ContextMenuSub>
        <ContextMenuItem disabled={ids.length === 0} onSelect={() => ids.forEach((id) => void actions.setRead(id, true))}>
          <Icon name="MailOpen" className="size-4" /> Mark all as read
        </ContextMenuItem>
        <ContextMenuSeparator />
        {section.id !== null ? (
          <ContextMenuItem onSelect={() => setSectionDialog({ mode: "rename", id: section.id!, name: section.name })}>
            <Glyph name="pencil" className="size-4" /> Rename…
          </ContextMenuItem>
        ) : null}
        <ContextMenuItem disabled={index <= 0} onSelect={() => moveSection(sectionKey(section.id), -1)}>
          <Icon name="ArrowUp" className="size-4" /> Move up
        </ContextMenuItem>
        <ContextMenuItem disabled={index === -1 || index >= sectionKeys.length - 1} onSelect={() => moveSection(sectionKey(section.id), 1)}>
          <Icon name="ArrowDown" className="size-4" /> Move down
        </ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuItem
          disabled={ids.length === 0}
          onSelect={() =>
            setConfirm({
              title: `Archive ${ids.length} thread${ids.length === 1 ? "" : "s"}?`,
              body: `Everything in ${section.name} will be archived. You can unarchive threads later.`,
              label: "Archive all",
              run: () => rpc.call("archive", { threadIds: ids }),
            })
          }
        >
          <Icon name="Archive" className="size-4" /> Archive all threads…
        </ContextMenuItem>
        {!section.isLane && section.id !== null ? (
          <ContextMenuItem
            className="text-destructive focus:text-destructive"
            onSelect={() =>
              setConfirm({
                title: `Delete "${section.name}"?`,
                body: `The section is removed and its ${ids.length} thread${ids.length === 1 ? "" : "s"} move back to Active. Threads are not deleted.`,
                label: "Delete section",
                run: () => sdk.threadSections.delete({ id: section.id! }),
              })
            }
          >
            <Icon name="Trash2" className="size-4" /> Delete section…
          </ContextMenuItem>
        ) : null}
      </>
    );
  };

  // Only a project this workspace owns, and not its last one, can move out. A
  // thread can be here through a section or by hand while its project lives elsewhere.
  const canMakeWorkspace = (projectId: string) =>
    workspace !== undefined && workspace.projectIds.length > 1 && workspace.projectIds.includes(projectId) && projectById.has(projectId);

  // Moves a project out of this workspace into a new one of its own, then shows it.
  // Saving a project into one workspace removes it from every other.
  const makeWorkspace = (project: { id: string; name: string }) => {
    // Workspace names are unique, and one is often named after its main project.
    const taken = new Set(workspaceState.workspaces.map((item) => item.name.toLowerCase()));
    let name = project.name;
    for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${project.name} ${n}`;
    void workspaceRpc
      .call("workspace_save", { id: null, name, projectIds: [project.id], sectionIds: [], pluginIds: [], sectionOrder: [] })
      .then(async (saved) => {
        await refreshWorkspaces();
        const next = {
          ...workspaceState,
          workspaces: [
            ...workspaceState.workspaces.map((item) => ({ ...item, projectIds: item.projectIds.filter((id) => id !== project.id) })),
            saved,
          ],
        };
        switchWorkspace(saved.id, { state: next, threads: allThreads, projects, currentThreadId: activeThreadId ?? null, navigate });
        toast.success(`${project.name} is now its own workspace`);
      })
      .catch((cause) => toast.error(errorText(cause)));
  };

  const projectMenu = (project: { id: string; name: string }) =>
    projectById.has(project.id) ? (
      <>
        <ContextMenuItem onSelect={() => actions.openNewThread({ projectId: project.id, focusPrompt: true })}>
          <Icon name="Plus" className="size-4" />
          <span className="truncate">New thread in {project.name}</span>
        </ContextMenuItem>
        {canMakeWorkspace(project.id) ? (
          <ContextMenuItem onSelect={() => makeWorkspace(project)}>
            <Icon name="Layers" className="size-4" />
            <span className="truncate">Make {project.name} its own workspace</span>
          </ContextMenuItem>
        ) : null}
      </>
    ) : null;

  const settingValues = useSettings().values;
  const createdOrder = settingValues?.createdRowOrder === true;
  const nowEnabled = settingValues?.nowQueue === true;
  const focusLimit = focusLimitOf(settingValues?.focusLimit);
  // Each row with everything under it. Now, the filters and their counts look at
  // subthreads too, and a match under a row brings the row along.
  const forest = useMemo(() => triageForest(threads, createdOrder), [threads, createdOrder]);
  const { liveThreads, liveRows, subthreads, trees, rootOf } = forest;
  // Waits and "no next step" depend on the clock, so the queue is rebuilt each minute.
  const nowMinute = Math.floor(now / 60_000);
  const lastNowOrder = useRef<readonly string[]>([]);
  const queue = useMemo(() => {
    const result = triageQueue(forest, state, { nowEnabled, activeThreadId: activeThreadId ?? null, now: Date.now(), previous: lastNowOrder.current });
    if (result && state) lastNowOrder.current = result.now.map((entry) => entry.thread.id);
    return result;
  }, [nowEnabled, state, forest, activeThreadId, nowMinute]);
  const nowEntries = queue?.entries ?? NO_ENTRIES;
  const surfacedBy = queue?.surfacedBy ?? NO_ENTRIES;

  // A thread the conductor briefed says what's needed instead of who holds it.
  const briefs = useConductorBriefs();
  const briefOf = useCallback((threadId: string) => briefs.get(threadId), [briefs]);
  // `fromSubthread`: the entry is a folded-away subthread's, shown on the row that holds it.
  const rowReason = (thread: PluginSidebarThread, queued: NowEntry | undefined, fromSubthread: boolean) =>
    triageReason(thread, queued, fromSubthread, { state, nowEnabled, now, briefOf });

  const [focusFull, setFocusFull] = useState<string | null>(null);
  const [dueTarget, setDueTarget] = useState<string | null>(null);
  const setFocus = (threadId: string, focused: boolean) =>
    rpc.call("focus_set", { threadId, focused }).catch((cause) => toast.error(errorText(cause)));
  // Threads in Focus across every workspace: the limit is on you, not on a tab.
  const focusedIds = allThreads.filter((thread) => !thread.isArchived && state?.focused[thread.id] !== undefined).map((thread) => thread.id);
  const toggleFocus = (threadId: string) => {
    if (state?.focused[threadId] !== undefined) void setFocus(threadId, false);
    else if (focusedIds.length >= focusLimit) setFocusFull(threadId);
    else void setFocus(threadId, true);
  };

  // Done looks at each candidate's branch PR too: bb may have opened one the agent never mentioned.
  // Only threads with a branch and no PR of their own need the lookup.
  const branchCandidates = useMemo(
    () => liveThreads.filter((thread) => thread.environment?.branchName && (state?.threadPrs[thread.id] ?? []).length === 0),
    [liveThreads, state?.threadPrs],
  );
  const branchCandidateIds = useMemo(() => new Set(branchCandidates.map((thread) => thread.id)), [branchCandidates]);
  const branchPrs = useBranchPrs(branchCandidates.map((thread) => thread.environment?.id));
  const branchPr = useCallback(
    (thread: PluginSidebarThread) => {
      const environmentId = thread.environment?.id;
      if (!environmentId || !branchCandidateIds.has(thread.id)) return null;
      return branchPrs.has(environmentId) ? branchPrs.get(environmentId) : undefined;
    },
    [branchPrs, branchCandidateIds],
  );

  const { groups, smartCounts, machineCounts, shown } = useMemo(() => {
    const sets = triageSets({ forest, state, activeThreadId: activeThreadId ?? null, branchPr, now: Date.now() });
    const model = triageGroups({
      forest,
      queue,
      sets,
      state,
      lanes,
      otherSections,
      sectionKeys,
      sectionKey,
      createdOrder,
      groupByProject: workspace?.groupByProject === true,
      projectName: (projectId) => projectById.get(projectId)?.name,
      smart,
      tagFilter,
      lastUpdated,
    });
    // The model says which header action a group has; here is what it runs.
    const groups = model.groups.map((group): Group => {
      const { action, ...rest } = group;
      const ids = group.threads.map((thread) => thread.id);
      switch (action) {
        case "archive-all":
          return { ...rest, action: { label: "Archive all", run: () => void rpc.call("archive", { threadIds: ids }) } };
        case "nudge-all":
          return { ...rest, action: { label: "Nudge all", run: () => ids.forEach((threadId) => void rpc.call("thread_reply", { threadId, text: NUDGE })) } };
        case "make-workspace":
          return group.project && canMakeWorkspace(group.project.id)
            ? { ...rest, action: { label: "Make workspace", run: () => makeWorkspace(group.project!) } }
            : rest;
        default:
          return rest;
      }
    });
    return { ...model, groups };
  }, [forest, queue, state, lanes, otherSections, sectionKeys, createdOrder, workspace, projectById, smart, tagFilter, lastUpdated, rpc, activeThreadId, branchPr, workspaceState, allThreads, projects, navigate]);

  const defaults = useMemo(
    () => ({ ...Object.fromEntries(groups.map((group) => [group.id, group.defaultCollapsed ?? false])), filters: true }),
    [groups],
  );
  const { isCollapsed, toggle, pruneFoldsOf } = useCollapsed(defaults);
  const filtersOpen = !isCollapsed("filters");
  const smartLabel = smart?.startsWith("machine:")
    ? machineLabel(machines?.hosts.find((host) => host.id === smart.slice(8))?.name ?? "Machine")
    : SMART.find((entry) => entry.id === smart)?.label;
  const activeFilters = [smartLabel, tagFilter && `#${tagFilter}`].filter(Boolean).join(" · ");
  // Folds of threads that are gone (deleted, or archived out of bb's list) are dropped.
  useEffect(() => {
    if (status !== "ready") return;
    const ids = new Set(allThreads.map((thread) => thread.id));
    pruneFoldsOf((threadId) => ids.has(threadId));
  }, [status, allThreads, pruneFoldsOf]);

  // Rows are memoized and keep the callbacks they were drawn with: these read the
  // list's latest state when called, so a row that didn't redraw never acts on old state.
  const latest = useRef({ toggleFocus, toggle, onNavigate });
  latest.current = { toggleFocus, toggle, onNavigate };
  // Subthreads start unfolded, as in bb's own list; folding is remembered per thread.
  // With a filter on, its matches show whatever is folded, as its sections do.
  const isFolded = (threadId: string) => isCollapsed(foldKey(threadId));
  const subthreadToggle = (thread: PluginSidebarThread) => {
    if (lastUpdated || shown) return undefined;
    const under = descendants(thread.id, subthreads);
    if (under.length === 0) return undefined;
    return {
      count: under.length,
      folded: isFolded(thread.id),
      // A folded thread still says when something under it needs you or is running.
      tone: under.some((child) => needsMe(child, state?.awaiting))
        ? ("needs" as const)
        : under.some((child) => child.status === "active" || child.status === "starting")
          ? ("running" as const)
          : null,
      onToggle: () => latest.current.toggle(foldKey(thread.id)),
    };
  };
  // On the All tab rows of every workspace sit together: a colored one says which it is.
  const workspaceTagOf = (thread: PluginSidebarThread) => {
    if (!workspacesOn || selectedWorkspace !== null) return undefined;
    const id = workspaceForThread(thread, workspaceState, allThreads);
    const owner = id === null ? undefined : workspaceState.workspaces.find((item) => item.id === id);
    return owner?.color ? { name: owner.name, color: owner.color } : undefined;
  };
  const renderRow = (thread: PluginSidebarThread, group: Group, depth: number, borrowed?: NowEntry) => (
    <ThreadRow
      key={thread.id}
      thread={thread}
      depth={depth}
      subthreads={subthreadToggle(thread)}
      workspaceState={workspaceState}
      workspaceTag={workspaceTagOf(thread)}
      onWorkspace={(workspaceId, automatic) => void workspaceRpc.call("workspace_assign", { threadId: thread.id, workspaceId, automatic }).then(refreshWorkspaces).catch((cause) => toast.error(errorText(cause)))}
      project={projectById.get(thread.projectId)}
      active={thread.id === activeThreadId}
      tags={tags[thread.id] ?? NO_TAGS}
      snoozeUntil={state?.snoozes[thread.id]?.until}
      watching={state?.watching[thread.id]}
      createdPrs={state?.threadPrs[thread.id]}
      running={state?.running[thread.id]}
      now={now}
      lanes={lanes}
      otherSections={otherSections}
      onNavigate={() => latest.current.onNavigate()}
      onSnooze={() => setSnoozeTarget(thread.id)}
      onUnsnooze={() =>
        void rpc.call("unsnooze", { threadId: thread.id })
      }
      onTag={() => setTagTarget(thread.id)}
      onRename={() => setRenameTarget(thread)}
      onNewSection={() => setSectionDialog({ mode: "create", name: "", threadId: thread.id })}
      machine={rowMachine(thread)}
      focused={nowEnabled && state?.focused[thread.id] !== undefined}
      onToggleFocus={nowEnabled ? () => latest.current.toggleFocus(thread.id) : undefined}
      due={nowEnabled ? state?.due[thread.id] : undefined}
      onSetDue={nowEnabled ? () => setDueTarget(thread.id) : undefined}
      reason={group.id === "snoozed" ? undefined : rowReason(thread, group.id === "now" || group.id === "moving" ? (nowEntries.get(thread.id) ?? borrowed) : undefined, borrowed !== undefined && !nowEntries.has(thread.id))}
    />
  );

  if (status === "loading" || (!workspaceReady && selectedWorkspace !== null)) {
    return (
      <p className="px-3 py-2 text-xs text-muted-foreground">
        Loading threads…
      </p>
    );
  }

  return (
    <DragContext.Provider value={drag}>
    <nav
      aria-label={lastUpdated ? "Threads by last update" : "Triage"}
      data-jf-color={workspacesOn ? workspace?.color : undefined}
      ref={listRef}
      onWheel={swipeOn ? onSwipe : undefined}
      className="jf-triage flex min-h-0 flex-1 flex-col overflow-y-auto px-1 pb-4"
    >
      <div className={cn("jf-triage-heading", lastUpdated && "jf-triage-heading-sticky")}>
        <button type="button" className="jf-filter-toggle" aria-expanded={filtersOpen} aria-controls={filterPanelId}
          onClick={() => toggle("filters")}>
          <Icon name="Filter" className="size-3.5" />
          <span>{activeFilters || "Filters"}</span>
          <Icon name={filtersOpen ? "ChevronUp" : "ChevronDown"} className="size-3" />
        </button>
        {activeFilters && <button type="button" aria-label="Clear filters" onClick={() => { setSmart(null); setTagFilter(null); }}>Clear</button>}
        <div className="jf-sidebar-view" role="group" aria-label="Thread view">
          <button type="button" aria-pressed={!lastUpdated} onClick={() => switchView("triage")}>Triage</button>
          <button type="button" aria-pressed={lastUpdated} onClick={() => switchView("last-updated")}>Last updated</button>
        </div>
        <span className="jf-triage-keyboard" title={`Keys on a focused row: 1–5 move to lane · s snooze · t tag${nowEnabled ? " · f Focus · d due date" : ""} · e archive · u unread${lastUpdated ? "" : " · ←/→ fold subthreads, ← to the parent"} · j/k move`}><Icon name="Info" className="size-3" /></span>
      </div>
      <div id={filterPanelId} hidden={!filtersOpen}>
        <div className="jf-triage-filters">
          {SMART.filter((entry) => entry.id === "needs" || smartCounts[entry.id] > 0 || smart === entry.id).map((entry) => (
            <FilterChip
              key={entry.id}
              hint={entry.hint}
              active={smart === entry.id}
              onClick={() => setSmart((current) => (current === entry.id ? null : entry.id))}
              glyph={entry.glyph}
              tone={entry.tone}
              label={entry.label}
              count={smartCounts[entry.id]}
            />
          ))}
        </div>
        {(machines?.hosts.length ?? 0) > 1 && (
          <details className="jf-machine-filters" key={smart?.startsWith("machine:") ? "selected-machine" : "machines"}
            open={smart?.startsWith("machine:") ? true : undefined}>
            <summary><Icon name="Terminal" className="size-3.5" /><span>Machines</span><Icon name="ChevronDown" className="size-3" /></summary>
            <div className="jf-triage-filters">
              {machines?.hosts
                .filter((host) => (machineCounts.get(host.id) ?? 0) > 0 || smart === `machine:${host.id}`)
                .map((host) => {
                  const id = `machine:${host.id}` as const;
                  return (
                    <FilterChip
                      key={id}
                      hint={`Threads running on ${machineLabel(host.name)}${host.connected ? "" : " (offline)"}`}
                      active={smart === id}
                      onClick={() => setSmart((current) => (current === id ? null : id))}
                      glyph="terminal"
                      tone={host.connected ? tone("muted") : tone("faint")}
                      label={machineLabel(host.name)}
                      count={machineCounts.get(host.id) ?? 0}
                    />
                  );
                })}
            </div>
          </details>
        )}
        {knownTags.length > 0 ? (
          <div className="flex flex-wrap gap-1 px-2 pt-1">
            {knownTags.map((tag) => (
              <button
                key={tag}
                type="button"
                aria-pressed={tagFilter === tag}
                onClick={() => setTagFilter((current) => (current === tag ? null : tag))}
                className="jf-tag-chip"
              >
                #{tag}
              </button>
            ))}
          </div>
        ) : null}
      </div>
      {/* Before the groups: a new install has no sections, so no "Your sections" divider to hang it on. */}
      {!lastUpdated && <MissingLanesHint sections={sections} pinned={state?.laneSections ?? {}} />}
      {groups.map((group) => {
        if (group.id === "last-updated") {
          return group.threads.length > 0 ? group.threads.map((thread) => renderRow(thread, group, 0)) : (
            <p key={group.id} className="px-3 py-2 text-xs text-muted-foreground">
              {activeFilters ? "No matching threads." : "No threads yet."}
            </p>
          );
        }
        const keepEmpty =
          group.id === "needs-me" || group.id === "now" || group.id.startsWith("smart:") || group.id.startsWith("section:") || group.firstUserGroup;
        if (group.threads.length === 0 && !keepEmpty) return null;
        const collapsed = group.id.startsWith("smart:") ? false : isCollapsed(group.id);
        const limit = expanded[group.id] ? Infinity : (group.limit ?? Infinity);
        return (
          <section
            key={group.id}
            {...(group.section ? { [DROP_ATTR]: sectionKey(group.section.id), [SECTION_ATTR]: sectionKey(group.section.id) } : group.project ? { [DROP_ATTR]: ACTIVE_DROP } : {})}
            className={cn(
              "relative rounded-md transition-colors",
              drag.dragging && drag.dragging.over === (group.section ? sectionKey(group.section.id) : group.project ? ACTIVE_DROP : undefined) && "bg-accent/70 ring-1 ring-ring/40",
              group.section && sectionDrag.dragging?.key === sectionKey(group.section.id) && "opacity-40",
            )}
          >
            {group.section && sectionDrag.dragging?.over === sectionKey(group.section.id) ? (
              <div
                aria-hidden="true"
                className={cn(
                  "pointer-events-none absolute inset-x-2 z-10 h-0.5 rounded-full bg-primary",
                  sectionDrag.dragging.after ? "-bottom-px" : "top-0",
                )}
              />
            ) : null}
            {group.firstUserGroup ? (
              <div className="jf-sections-divider group/divider mx-2 mt-6 flex items-center gap-2 text-[10px] font-medium uppercase tracking-wider text-muted-foreground/70">
                Your sections
                <span className="h-px flex-1 bg-border" />
                <button
                  type="button"
                  onClick={() => setSectionDialog({ mode: "create", name: "" })}
                  className="rounded px-1 normal-case tracking-normal text-muted-foreground hover:bg-accent hover:text-foreground"
                  title="New section"
                >
                  + New section
                </button>
              </div>
            ) : null}
            <GroupHeader
              title={group.title}
              count={group.count ?? group.threads.length}
              collapsed={collapsed}
              onToggle={() => toggle(group.id)}
              action={group.action}
              hint={group.hint}
              dynamic={group.dynamic}
              menu={group.project ? projectMenu(group.project) : sectionMenu(group)}
              auto={group.auto}
              {...(group.section && !smart ? { onDragStart: (event: ReactPointerEvent<HTMLElement>) => sectionDrag.start(sectionKey(group.section!.id), event) } : {})}
            />
            {collapsed ? null : group.threads.length === 0 ? (
              <p className="py-1 pl-6 pr-2 text-xs text-muted-foreground">
                {group.id === "now" && !state ? "Loading…" : group.id === "needs-me" || group.id === "now" ? "You’re all caught up." : "No threads yet."}
              </p>
            ) : (
              <>
                {group.threads.slice(0, limit).flatMap((thread) => {
                  if (lastUpdated) return [renderRow(thread, group, 0)];
                  const under = shown ? subthreadRows(thread.id, subthreads, () => false, shown) : subthreadRows(thread.id, subthreads, isFolded);
                  // A row in Now only for a subthread folded away under it says why itself,
                  // in the subthread's words (its conductor headline, if it has one).
                  const via = group.id === "now" || group.id === "moving" ? surfacedBy.get(thread.id) : undefined;
                  const borrowed = via && !nowEntries.has(thread.id) && !under.some((row) => row.thread.id === via.thread.id) ? via : undefined;
                  return [renderRow(thread, group, 0, borrowed), ...under.map((row) => renderRow(row.thread, group, row.depth))];
                })}
                {group.threads.length > limit ? (
                  <button
                    type="button"
                    className="py-1 pl-6 pr-2 text-xs text-muted-foreground hover:text-foreground"
                    onClick={() =>
                      setExpanded((current) => ({
                        ...current,
                        [group.id]: true,
                      }))
                    }
                  >
                    Show {group.threads.length - limit} more
                  </button>
                ) : null}
              </>
            )}
          </section>
        );
      })}
      {dueTarget === null ? null : <DueDialog threadId={dueTarget} onClose={() => setDueTarget(null)} />}
      {focusFull === null ? null : (
        <FocusLimitDialog
          limit={focusLimit}
          focusedIds={focusedIds}
          onReplace={(dropped) => {
            void setFocus(dropped, false).then(() => setFocus(focusFull, true));
            setFocusFull(null);
          }}
          onKeepAll={() => {
            void setFocus(focusFull, true);
            setFocusFull(null);
          }}
          onClose={() => setFocusFull(null)}
        />
      )}
      {snoozeTarget === null ? null : (
        <SnoozeDialog
          threadId={snoozeTarget}
          open
          onOpenChange={(open) => (open ? undefined : setSnoozeTarget(null))}
        />
      )}
      {sectionDialog === null ? null : (
        <SectionNameDialog
          title={sectionDialog.mode === "create" ? "New section" : "Rename section"}
          initial={sectionDialog.name}
          onSave={(name) =>
            sectionDialog.mode === "create"
              ? sdk.threadSections.create({ name }).then(async (section) => {
                  if (workspace) {
                    await workspaceRpc.call("workspace_save", { ...workspace, sectionIds: [...workspace.sectionIds, section.id] });
                    await refreshWorkspaces();
                  }
                  if (sectionDialog.threadId) await sdk.threads.update({ threadId: sectionDialog.threadId, sectionId: section.id });
                  return section;
                })
              : sdk.threadSections.update({ id: sectionDialog.id!, name }).then((result) => {
                  const from = hostSections.find((section) => section.id === sectionDialog.id)?.name;
                  if (from !== undefined) setRenamed((current) => ({ ...current, [sectionDialog.id!]: { from, to: name } }));
                  return result;
                })
          }
          onClose={() => setSectionDialog(null)}
        />
      )}
      {confirm === null ? null : (
        <ConfirmDialog
          title={confirm.title}
          body={confirm.body}
          confirmLabel={confirm.label}
          onConfirm={confirm.run}
          onClose={() => setConfirm(null)}
        />
      )}
      {renameTarget === null ? null : (
        <RenameDialog
          thread={renameTarget}
          onClose={() => setRenameTarget(null)}
        />
      )}
      {tagTarget === null ? null : (
        <TagDialog
          threadId={tagTarget}
          tags={tags[tagTarget] ?? []}
          knownTags={knownTags}
          onClose={() => setTagTarget(null)}
        />
      )}
      {drag.dragging ? (
        <div
          className="pointer-events-none fixed z-50 max-w-64 truncate rounded-md border border-border bg-popover px-2 py-1 text-xs shadow-md"
          style={{ left: drag.dragging.x + 12, top: drag.dragging.y + 8 }}
        >
          {drag.dragging.title}
          <span className="ml-1 text-muted-foreground">{drag.dragging.over ? "→ drop to move" : ""}</span>
        </div>
      ) : null}
    </nav>
    </DragContext.Provider>
  );
}

// --- homepage digest ---------------------------------------------------------------

export function EmptyState({ children }: { children: ReactNode }) {
  return (
    <div
      role="status"
      className="jf-empty-state rounded-lg border border-border px-4 py-5 text-center text-xs text-muted-foreground"
    >
      {children}
    </div>
  );
}
