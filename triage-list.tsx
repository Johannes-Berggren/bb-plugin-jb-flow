// The Triage thread list: the sidebar that replaces bb's own when its setting is on.
import { toast } from "sonner";
import { useWorkspaces, useSelectedWorkspace, switchWorkspace } from "./workspace-client";
import { useWorkspaceSwipe, sidebarBlock, slideIn, tabDirection } from "./workspace-ui";
import { inWorkspace, workspaceForThread } from "./workspaces";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { PointerEvent as ReactPointerEvent, ReactNode } from "react";
import { experimental_useSidebarThreads as useSidebarThreads, useBbNavigate, useSdk, useSettings } from "@get-bb/plugin-sdk/app";
import type { PluginSidebarThread, PluginThreadListProps } from "@get-bb/plugin-sdk/app";
import { useTriageBranchPr } from "./branch-pr";
import { useSidebarThreadActions } from "./thread-actions";
import { useNow } from "./ui-extras";
import { descendants, foldKey, pruneFolds, subthreadRows } from "./subthreads";
import { resolveLanes, sectionNames } from "./lanes";
import { attentionNeeded } from "./assessment";
import { entryFor, sidebarNowThread, focusLimitOf, type NowEntry } from "./now-model";
import { useConductorBriefs } from "./conductor-client";
import { foldStorage, saveSidebarView, useSidebarView, type SidebarSort, type SidebarView } from "./sidebar-view";
import { SMART, otherSectionsOf, sectionKeysOf, threadHost, triageForest, triageGroups, triageQueue, triageReason, triageSets, type TriageFilter } from "./triage-model";
import { ContextMenuItem, ContextMenuLabel, ContextMenuSeparator, ContextMenuShortcut, ContextMenuSub, ContextMenuSubContent, ContextMenuSubTrigger } from "@/components/ui/context-menu";
import * as DropdownMenuPrimitive from "@radix-ui/react-dropdown-menu";
import { usePortalScopeProps } from "@/lib/portal-scope";
import { Glyph } from "@/components/ui/glyph";
import type { GlyphName } from "@/components/ui/glyph";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import { tone } from "./tone";
import { useFlowState, errorText } from "./flow-state";
import { BulkTagDialog, SnoozeDialog, TagDialog, RenameDialog, SectionNameDialog, ConfirmDialog, DueDialog, FocusLimitDialog } from "./dialogs";
import { bulkResult, neighbourId, pruned, rangeIds, toggled } from "./selection";
import { Group, ThreadRow, GroupHeader, machineLabel } from "./thread-row";
import { ACTIVE_DROP, DROP_ATTR, DragContext, useThreadDrag, SECTION_ATTR, sectionKey, useSectionDrag } from "./drag";
import { MissingLanesHint } from "./settings-panels";
import { CATCH_UP_EVENT } from "./catch-up-model";
/** Sent by "Nudge" on a stalled thread. */
const NUDGE =
  "You said you'd report back, but this thread went idle and nothing is running. Check the current state now, then continue or tell me what's blocking.";
/** One shared empty map while Now is off, so rows don't see a new one each render. */
const NO_ENTRIES: ReadonlyMap<string, NowEntry> = new Map();
const NO_TAGS: readonly string[] = [];
const NO_SELECTION: ReadonlySet<string> = new Set();

const GROUPS = { triage: "Sections", projects: "Projects", flat: "None" } as const;
const SORTS = { updated: "Last updated", created: "Date created" } as const;

function ViewOptions<T extends string>({ label, items, value, onChange }: {
  label: string;
  items: Record<T, string>;
  value: T;
  onChange: (value: T) => void;
}) {
  return (
    <DropdownMenuPrimitive.RadioGroup aria-label={label} value={value} onValueChange={(id) => onChange(id as T)}>
      <DropdownMenuPrimitive.Label className="px-2 py-1.5 text-xs font-medium text-muted-foreground">{label}</DropdownMenuPrimitive.Label>
      {(Object.keys(items) as T[]).map((id) => (
        <DropdownMenuPrimitive.RadioItem key={id} value={id} onSelect={(event) => event.preventDefault()}
          className="flex cursor-default select-none items-center gap-2 rounded-sm px-2 py-2 text-xs outline-none data-[highlighted]:bg-state-hover">
          <span className="flex-1">{items[id]}</span>
          <DropdownMenuPrimitive.ItemIndicator><Icon name="Check" className="size-3.5" /></DropdownMenuPrimitive.ItemIndicator>
        </DropdownMenuPrimitive.RadioItem>
      ))}
    </DropdownMenuPrimitive.RadioGroup>
  );
}

function ViewMenu({ view, sort, onChange }: {
  view: SidebarView;
  sort: SidebarSort;
  onChange: (view: SidebarView) => void;
}) {
  const portalScope = usePortalScopeProps();
  return (
    <DropdownMenuPrimitive.Root>
      <DropdownMenuPrimitive.Trigger asChild>
        <button type="button" className="jf-sidebar-view" aria-label={`View, ${GROUPS[view.group]}, ${SORTS[sort]}`}
          title={`Group by ${GROUPS[view.group]} · Sort by ${SORTS[sort]}`}>
          View <span>{view.group === "flat" ? "Flat" : GROUPS[view.group]}<span> · {sort === "created" ? "Created" : "Updated"}</span></span>
          <Icon name="ChevronDown" className="size-3" />
        </button>
      </DropdownMenuPrimitive.Trigger>
      <DropdownMenuPrimitive.Portal>
        <DropdownMenuPrimitive.Content {...portalScope} align="end" sideOffset={4}
          className="z-50 max-h-[var(--radix-dropdown-menu-content-available-height)] min-w-44 overflow-y-auto rounded-md border bg-popover p-1 text-popover-foreground shadow-md">
          <ViewOptions label="Group by" items={GROUPS} value={view.group} onChange={(group) => onChange({ ...view, group })} />
          <DropdownMenuPrimitive.Separator className="my-1 h-px bg-border" />
          <ViewOptions label="Sort by" items={SORTS} value={sort} onChange={(next) => onChange({ ...view, sort: next })} />
          {view.sort !== undefined && (
            <DropdownMenuPrimitive.Item onSelect={() => onChange({ group: view.group })}
              className="cursor-default select-none rounded-sm px-2 py-2 text-xs text-muted-foreground outline-none data-[highlighted]:bg-state-hover">
              Use default sort
            </DropdownMenuPrimitive.Item>
          )}
        </DropdownMenuPrimitive.Content>
      </DropdownMenuPrimitive.Portal>
    </DropdownMenuPrimitive.Root>
  );
}

function useCollapsed(defaults: Record<string, boolean>, key: string) {
  const read = () => {
    try {
      const value = JSON.parse(localStorage.getItem(key) ?? "{}");
      return Object.fromEntries(Object.entries(value).filter(([, v]) => typeof v === "boolean")) as Record<string, boolean>;
    } catch { return {}; }
  };
  const [saved, setSaved] = useState(() => ({ key, value: read() }));
  const stored = saved.key === key ? saved.value : read();
  if (saved.key !== key) setSaved({ key, value: stored });
  const setStored = useCallback((change: (current: Record<string, boolean>) => Record<string, boolean>) => {
    setSaved((previous) => {
      const value = change(previous.value);
      if (value === previous.value) return previous;
      try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* Session only */ }
      return { key, value };
    });
  }, [key]);
  const isCollapsed = (id: string) => stored[id] ?? defaults[id] ?? false;
  const toggle = (id: string) =>
    setStored((current) => {
      const next = {
        ...current,
        [id]: !(current[id] ?? defaults[id] ?? false),
      };
      return next;
    });
  /** Forgets subthread folds for threads that are gone, so the store doesn't grow with every fold. */
  const pruneFoldsOf = useCallback((exists: (threadId: string) => boolean) =>
    setStored((current) => {
      const next = pruneFolds(current, exists);
      if (next === null) return current;
      return next;
    }), [setStored]);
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
  // Several rows at once: ⌘/Ctrl-click, Shift-click, x and Shift+J/K, or Select in a row's menu.
  const [selected, setSelected] = useState<ReadonlySet<string>>(NO_SELECTION);
  // Touch: after Select in a row's menu, a tap selects instead of opening.
  const [selecting, setSelecting] = useState(false);
  const selectionAnchor = useRef<string | null>(null);
  const [bulkDialog, setBulkDialog] = useState<"snooze" | "tag" | null>(null);
  const clearSelection = useCallback(() => {
    setSelected(NO_SELECTION);
    setSelecting(false);
    setBulkDialog(null);
    selectionAnchor.current = null;
  }, []);

  const projectById = useMemo(
    () => new Map(projects.map((project) => [project.id, project])),
    [projects],
  );
  const lanes = useMemo(() => resolveLanes(sections, state?.laneSections), [sections, sectionNames(sections), state?.laneSections]);
  const otherSections = useMemo(
    () => otherSectionsOf({ sections, lanes, snoozedSectionId: state?.snoozedSectionId, selectedWorkspace, workspaceSectionIds: workspace?.sectionIds, threads }),
    [sections, lanes, state?.snoozedSectionId, selectedWorkspace, workspace, threads],
  );
  const tags = useMemo(() => state?.tags ?? {}, [state]);
  const knownTags = useMemo(
    () => [...new Set(Object.entries(tags).filter(([id]) => threads.some((thread) => thread.id === id)).flatMap(([, values]) => values))].sort(),
    [tags, threads],
  );

  const filterPanelId = useId();
  const view = useSidebarView(selectedWorkspace);
  const { group: grouping } = view;
  const flat = grouping === "flat";
  const [smart, setSmart] = useState<TriageFilter | null>(null);
  useEffect(() => { setTagFilter(null); setSmart(null); setExpanded({}); clearSelection(); }, [selectedWorkspace]);
  // A filter hides rows: don't act on ones you can't see.
  useEffect(() => clearSelection(), [smart, tagFilter, clearSelection]);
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
      // Dropping one row of a selection moves them all.
      if (latest.current.selected.has(threadId) && latest.current.selected.size > 1) return void latest.current.bulkMove(sectionId);
      void sdk.threads.update({ threadId, sectionId });
    },
    [sdk],
  );
  const drag = useThreadDrag(onDrop);
  const navigate = useBbNavigate();
  const settingValues = useSettings().values;
  const swipeOn = settingValues?.workspaceSwipe === true;
  const workspacesOn = settingValues?.workspaces === true;
  const catchUpOn = settingValues?.catchUp === true;
  const onSwipe = useWorkspaceSwipe();
  const listRef = useRef<HTMLElement>(null);
  const switchView = (next: SidebarView) => {
    if (next.group === grouping && next.sort === view.sort) return;
    if (next.group !== grouping) setExpanded({});
    if (listRef.current) listRef.current.scrollTop = 0;
    saveSidebarView(selectedWorkspace, next);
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
    () => sectionKeysOf(lanes, otherSections, workspace?.sectionOrder.length ? workspace.sectionOrder : state?.sectionOrder ?? []),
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
          <ContextMenuSubContent className="max-h-[min(20rem,var(--radix-context-menu-content-available-height))] w-56">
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
                body: `The section is removed and its ${ids.length} thread${ids.length === 1 ? "" : "s"} return to automatic sorting. Threads are not deleted.`,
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

  const sort = view.sort ?? (settingValues?.createdRowOrder === true ? "created" : "updated");
  const createdOrder = sort === "created";
  const rowDetails = settingValues?.rowDetails === true;
  const nowEnabled = settingValues?.nowQueue === true;
  const focusLimit = focusLimitOf(settingValues?.focusLimit);
  // Each row with everything under it. Now, the filters and their counts look at
  // subthreads too, and a match under a row brings the row along.
  const forest = useMemo(() => triageForest(threads, createdOrder, allThreads), [threads, createdOrder, allThreads]);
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

  const branchPr = useTriageBranchPr(liveThreads, state);
  const { groups, smartCounts, machineCounts, shown, assess } = useMemo(() => {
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
      group: grouping,
      projectName: (projectId) => projectById.get(projectId)?.name,
      smart,
      tagFilter,
    });
    // The model says which header action a group has; here is what it runs.
    const groups = model.groups.map((group): Group => {
      const { action, ...rest } = group;
      const ids = group.threads.map((thread) => thread.id);
      switch (action) {
        case "archive-all":
          return { ...rest, action: { label: "Archive all", run: () => {
            const roots = ids.map((threadId) => ({
              threadId, members: (trees.get(threadId) ?? []).map(({ id, updatedAt }) =>
                ({ id, updatedAt, hash: state?.replies?.[id]?.hash ?? "" })),
            }));
            setConfirm({
              title: `Archive ${ids.length} completed thread${ids.length === 1 ? "" : "s"}?`,
              body: "Each thread and its children will be checked again. Changed or uncertain threads stay open.",
              label: "Archive all",
              run: async () => {
                try {
                  const result = await rpc.call("archive_done", { roots });
                  if (result.skipped.length) toast.error(`Kept ${result.skipped.length} open. ${result.skipped[0]}`);
                } catch (error) {
                  toast.error(errorText(error));
                }
              },
            });
          } } };
        case "nudge-all":
          return { ...rest, action: { label: "Nudge all", run: () => ids.forEach((threadId) => void rpc.call("thread_reply", { threadId, text: NUDGE })) } };
        case "catch-up":
          // The same threads, one card at a time. Without Catch up the header has no action.
          return catchUpOn
            ? { ...rest, action: { label: "Catch up", run: () => window.dispatchEvent(new CustomEvent(CATCH_UP_EVENT)) } }
            : rest;
        case "make-workspace":
          return group.project && canMakeWorkspace(group.project.id)
            ? { ...rest, action: { label: "Make workspace", run: () => makeWorkspace(group.project!) } }
            : rest;
        default:
          return rest;
      }
    });
    return { ...model, groups, assess: sets.assess };
  }, [forest, queue, state, grouping, trees, nowMinute, lanes, otherSections, sectionKeys, createdOrder, workspace, projectById, smart, tagFilter, rpc, activeThreadId, branchPr, workspaceState, allThreads, projects, navigate, catchUpOn]);

  const defaults = useMemo(
    () => ({ ...Object.fromEntries(groups.map((group) => [group.id, group.defaultCollapsed ?? false])), filters: true }),
    [groups],
  );
  const { isCollapsed, toggle, pruneFoldsOf } = useCollapsed(defaults, foldStorage(selectedWorkspace, grouping));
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

  // --- several rows at once ---
  const liveById = useMemo(() => new Map(liveThreads.map((thread) => [thread.id, thread])), [liveThreads]);
  // Rows that leave the list leave the selection.
  useEffect(() => setSelected((current) => pruned(current, (id) => liveById.has(id))), [liveById]);
  // Every row the list shows, subthreads included, in its order: a selection keeps this order.
  const listOrder = useMemo(
    () => flat
      ? groups.flatMap((group) => group.threads.map((thread) => thread.id))
      : [...new Set(groups.flatMap((group) => group.threads.flatMap((thread) => [thread.id, ...descendants(thread.id, subthreads).map((child) => child.id)])))],
    [groups, subthreads, flat],
  );
  const selectedIds = useMemo(() => {
    if (selected.size === 0) return NO_TAGS;
    const ordered = listOrder.filter((id) => selected.has(id));
    return [...ordered, ...[...selected].filter((id) => !ordered.includes(id))];
  }, [listOrder, selected]);
  /** The rows on screen, top to bottom: what Shift-click and Shift+J/K walk. */
  const rowsOnScreen = () =>
    Array.from(listRef.current?.querySelectorAll<HTMLElement>("[data-jb-flow-row]") ?? [], (row) => row.dataset.jbFlowRow!);
  const select = (threadId: string, how: "toggle" | "range" | "down" | "up" | "start") => {
    if (how === "toggle") {
      const next = toggled(selected, threadId);
      setSelected(next);
      if (next.size === 0) setSelecting(false);
      selectionAnchor.current = threadId;
      return;
    }
    if (how === "start") setSelecting(true);
    if (how === "range") {
      setSelected(new Set([...selected, ...rangeIds(rowsOnScreen(), selectionAnchor.current, threadId)]));
      selectionAnchor.current ??= threadId;
      return;
    }
    const next = how === "down" || how === "up" ? neighbourId(rowsOnScreen(), threadId, how === "down" ? 1 : -1) : null;
    setSelected(new Set([...selected, threadId, ...(next ? [next] : [])]));
    selectionAnchor.current ??= threadId;
    if (next) listRef.current?.querySelector<HTMLElement>(`[data-jb-flow-row="${CSS.escape(next)}"]`)?.focus();
  };
  const titleOf = (id: string) => liveById.get(id)?.displayTitle ?? "Untitled thread";
  /** Runs one action per thread, then one toast for all of them. */
  const runBulk = async (
    words: { done: string; verb: string; after?: string },
    ids: readonly string[],
    run: (threadId: string) => Promise<unknown>,
  ) => {
    clearSelection();
    const results = await Promise.allSettled(ids.map(run));
    const { ok, error } = bulkResult(words, ids, results, titleOf);
    if (error) toast.error(error);
    return { ok, done: ids.filter((_, index) => results[index]!.status === "fulfilled") };
  };
  const bulkArchive = async () => {
    // Archiving a thread takes its subthreads along (bb does), so a selected subthread under a selected row is left to it.
    const ids = selectedIds.filter((id) => {
      for (let parent = liveById.get(id)?.parentThreadId; parent; parent = liveById.get(parent)?.parentThreadId) if (selected.has(parent)) return false;
      return true;
    });
    // Pinned threads are the ones people keep working in: as with E on one row, a selection leaves them.
    const pinned = ids.filter((id) => liveById.get(id)?.isPinned);
    const archiving = ids.filter((id) => !pinned.includes(id));
    if (archiving.length === 0) {
      toast("Pinned threads aren't archived from a selection. Unpin them first.");
      return;
    }
    const { ok, done } = await runBulk({ done: "Archived", verb: "archive" }, archiving, (threadId) => sdk.threads.archive({ threadId }));
    if (!ok) return;
    toast(`${ok}${pinned.length > 0 ? ` Kept ${pinned.length} pinned.` : ""}`, {
      action: {
        label: "Undo",
        onClick: () =>
          void Promise.allSettled(done.map((threadId) => sdk.threads.unarchive({ threadId }))).then((results) => {
            const { error } = bulkResult({ done: "Restored", verb: "restore" }, done, results, titleOf);
            if (error) toast.error(error);
          }),
      },
    });
  };
  const bulkMove = async (sectionId: string | null) => {
    const { ok } = await runBulk({ done: "Moved", verb: "move" }, selectedIds, (threadId) => sdk.threads.update({ threadId, sectionId }));
    if (ok) toast(ok);
  };
  const anyUnread = selectedIds.some((id) => liveById.get(id)?.isUnread);
  const bulkRead = async (read: boolean) => {
    const { ok } = await runBulk({ done: "Marked", verb: "mark", after: read ? " read" : " unread" }, selectedIds, (threadId) => actions.setRead(threadId, read));
    if (ok) toast(ok);
  };
  /** A row key while rows are selected: e, s, t, u and the lane keys act on all of them. */
  const selectionKey = (key: string) => {
    const lane = lanes.find((candidate) => candidate.key === key);
    if (lane) void bulkMove(lane.sectionId);
    else if (key === "e") void bulkArchive();
    else if (key === "s") setBulkDialog("snooze");
    else if (key === "t") setBulkDialog("tag");
    else if (key === "u") void bulkRead(anyUnread);
    else return false;
    return true;
  };
  const moveTargets = [
    ...lanes.map((lane) => ({ key: `lane:${lane.id}`, sectionId: lane.sectionId, name: lane.title, hint: lane.key })),
    ...otherSections.map((section) => ({ key: section.id, sectionId: section.id as string | null, name: section.name, hint: undefined })),
  ];
  /** A selected row's menu, when several are selected. */
  const selectionMenu = () => (
    <>
      <ContextMenuLabel>{selected.size} selected</ContextMenuLabel>
      <ContextMenuItem onSelect={() => void bulkArchive()}>
        <Icon name="Archive" className="size-4" /> Archive
        <ContextMenuShortcut>E</ContextMenuShortcut>
      </ContextMenuItem>
      <ContextMenuItem onSelect={() => setBulkDialog("snooze")}>
        <Glyph name="alarm" className="size-4" /> Snooze…
        <ContextMenuShortcut>S</ContextMenuShortcut>
      </ContextMenuItem>
      <ContextMenuSub>
        <ContextMenuSubTrigger>
          <Glyph name="folderMove" className="size-4" /> Move to
        </ContextMenuSubTrigger>
        <ContextMenuSubContent className="w-52">
          {moveTargets.map((target) => (
            <ContextMenuItem key={target.key} onSelect={() => void bulkMove(target.sectionId)}>
              {target.name}
              {target.hint ? <ContextMenuShortcut>{target.hint}</ContextMenuShortcut> : null}
            </ContextMenuItem>
          ))}
        </ContextMenuSubContent>
      </ContextMenuSub>
      <ContextMenuItem onSelect={() => setBulkDialog("tag")}>
        <Glyph name="tag" className="size-4" /> Tags…
        <ContextMenuShortcut>T</ContextMenuShortcut>
      </ContextMenuItem>
      <ContextMenuItem onSelect={() => void bulkRead(anyUnread)}>
        <Icon name={anyUnread ? "MailOpen" : "Mail"} className="size-4" /> {anyUnread ? "Mark as read" : "Mark as unread"}
        <ContextMenuShortcut>U</ContextMenuShortcut>
      </ContextMenuItem>
      <ContextMenuSeparator />
      <ContextMenuItem onSelect={clearSelection}>
        <Icon name="X" className="size-4" /> Clear selection
        <ContextMenuShortcut>Esc</ContextMenuShortcut>
      </ContextMenuItem>
    </>
  );
  const portalScope = usePortalScopeProps();

  // Rows are memoized and keep the callbacks they were drawn with: these read the
  // list's latest state when called, so a row that didn't redraw never acts on old state.
  const latest = useRef({ toggleFocus, toggle, onNavigate, clearSelection, select, selectionKey, selectionMenu, bulkMove, selected });
  latest.current = { toggleFocus, toggle, onNavigate, clearSelection, select, selectionKey, selectionMenu, bulkMove, selected };
  // Subthreads start unfolded, as in bb's own list; folding is remembered per thread.
  // With a filter on, its matches show whatever is folded, as its sections do.
  const isFolded = (threadId: string) => isCollapsed(foldKey(threadId));
  const subthreadToggle = (thread: PluginSidebarThread) => {
    if (flat || shown) return undefined;
    const under = descendants(thread.id, subthreads);
    if (under.length === 0) return undefined;
    return {
      count: under.length,
      folded: isFolded(thread.id),
      // A folded thread still says when something under it needs you or is running.
      tone: under.some((child) => attentionNeeded(assess(child)))
        ? ("needs" as const)
        : under.some((child) => child.status === "active" || child.status === "starting")
          ? ("running" as const)
          : null,
      onToggle: () => latest.current.toggle(foldKey(thread.id)),
    };
  };
  // On the All tab rows of every workspace sit together: a colored one says which it is.
  // Rows without a color keep the dot's room, so every title starts on the same edge.
  const showsWorkspaceDots = workspacesOn && selectedWorkspace === null && workspaceState.workspaces.some((item) => item.color);
  const workspaceTagOf = (thread: PluginSidebarThread) => {
    if (!showsWorkspaceDots) return undefined;
    const id = workspaceForThread(thread, workspaceState, allThreads);
    const owner = id === null ? undefined : workspaceState.workspaces.find((item) => item.id === id);
    return owner?.color ? { name: owner.name, color: owner.color } : null;
  };
  // The detail line names the project only when the list mixes projects.
  const rowDetailsOf = useMemo(() => ({ project: new Set(liveThreads.map((thread) => thread.projectId)).size > 1 }), [liveThreads]);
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
      details={rowDetails ? rowDetailsOf : undefined}
      active={thread.id === activeThreadId}
      tags={tags[thread.id] ?? NO_TAGS}
      snoozeUntil={state?.snoozes[thread.id]?.until}
      watching={state?.watching[thread.id]}
      createdPrs={state?.threadPrs[thread.id]}
      running={state?.running[thread.id]}
      assessment={assess(thread)}
      attentionChildId={borrowed?.thread.id}
      evidence={state?.replies?.[thread.id]}
      now={now}
      lanes={lanes}
      otherSections={otherSections}
      onNavigate={() => {
        // Opening a thread with a plain click ends a selection.
        latest.current.clearSelection();
        latest.current.onNavigate();
      }}
      selected={selected.has(thread.id)}
      selectionSize={selected.size}
      selecting={selecting}
      onSelect={(how) => latest.current.select(thread.id, how)}
      onSelectionKey={(key) => latest.current.selectionKey(key)}
      selectionMenu={() => latest.current.selectionMenu()}
      dragThreadIds={selected.has(thread.id) && selected.size > 1 ? selectedIds : undefined}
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
      reason={group.id === "snoozed" ? undefined : rowReason(thread, borrowed ?? (group.id === "now" || group.id === "moving" ? nowEntries.get(thread.id) : undefined), borrowed !== undefined)}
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
      aria-label={flat ? (createdOrder ? "Threads by creation date" : "Threads by last update") : "Triage"}
      data-jf-color={workspacesOn ? workspace?.color : undefined}
      ref={listRef}
      onWheel={swipeOn ? onSwipe : undefined}
      onKeyDown={(event) => {
        // Esc in a dialog or menu (portalled, so outside the list) closes that, not the selection.
        if (event.key === "Escape" && selected.size > 0 && event.currentTarget.contains(event.target as Node)) {
          event.preventDefault();
          clearSelection();
        }
      }}
      className="jf-triage flex min-h-0 flex-1 flex-col overflow-y-auto px-1 pb-4"
    >
      {selected.size > 0 ? (
        <div className="jf-triage-heading jf-bulk-bar" role="toolbar" aria-label="Selected threads">
          <span className="jf-bulk-count" aria-live="polite">{selected.size} selected</span>
          <button type="button" aria-label="Archive" title="Archive (E)" onClick={() => void bulkArchive()}>
            <Icon name="Archive" className="size-3.5" />
          </button>
          <button type="button" aria-label="Snooze" title="Snooze (S)" onClick={() => setBulkDialog("snooze")}>
            <Glyph name="alarm" className="size-3.5" />
          </button>
          <DropdownMenuPrimitive.Root>
            <DropdownMenuPrimitive.Trigger asChild>
              <button type="button" aria-label="Move to" title="Move to a lane or section (1–5)">
                <Glyph name="folderMove" className="size-3.5" />
                <Icon name="ChevronDown" className="size-3" />
              </button>
            </DropdownMenuPrimitive.Trigger>
            <DropdownMenuPrimitive.Portal>
              <DropdownMenuPrimitive.Content
                {...portalScope}
                align="start"
                sideOffset={4}
                className="z-50 min-w-44 max-w-72 overflow-hidden rounded-md border bg-popover p-1 text-popover-foreground shadow-md"
              >
                {moveTargets.map((target) => (
                  <DropdownMenuPrimitive.Item
                    key={target.key}
                    className="relative flex cursor-default select-none items-center gap-2 rounded-sm px-2 py-1.5 text-xs outline-none data-[highlighted]:bg-state-hover"
                    onSelect={() => void bulkMove(target.sectionId)}
                  >
                    <span className="flex-1 truncate">{target.name}</span>
                    {target.hint ? <span className="text-muted-foreground">{target.hint}</span> : null}
                  </DropdownMenuPrimitive.Item>
                ))}
              </DropdownMenuPrimitive.Content>
            </DropdownMenuPrimitive.Portal>
          </DropdownMenuPrimitive.Root>
          <button type="button" aria-label="Tag" title="Add tags (T)" onClick={() => setBulkDialog("tag")}>
            <Glyph name="tag" className="size-3.5" />
          </button>
          <button
            type="button"
            aria-label={anyUnread ? "Mark as read" : "Mark as unread"}
            title={`${anyUnread ? "Mark as read" : "Mark as unread"} (U)`}
            onClick={() => void bulkRead(anyUnread)}
          >
            <Icon name={anyUnread ? "MailOpen" : "Mail"} className="size-3.5" />
          </button>
          <button type="button" className="ml-auto" aria-label="Clear selection" title="Clear selection (Esc)" onClick={clearSelection}>
            <Icon name="X" className="size-3.5" />
          </button>
        </div>
      ) : (
      <div className={cn("jf-triage-heading", flat && "jf-triage-heading-sticky")}>
        <button type="button" className="jf-filter-toggle" aria-expanded={filtersOpen} aria-controls={filterPanelId}
          onClick={() => toggle("filters")}>
          <Icon name="Filter" className="size-3.5" />
          <span>{activeFilters || "Filters"}</span>
          <Icon name={filtersOpen ? "ChevronUp" : "ChevronDown"} className="size-3" />
        </button>
        {activeFilters && <button type="button" aria-label="Clear filters" onClick={() => { setSmart(null); setTagFilter(null); }}>Clear</button>}
        <ViewMenu view={view} sort={sort} onChange={switchView} />
        <span className="jf-triage-keyboard" title={`Keys on a focused row: 1–5 move to lane · s snooze · t tag${nowEnabled ? " · f Focus · d due date" : ""} · e archive · u unread${flat ? "" : " · ←/→ fold subthreads, ← to the parent"} · j/k move · x select, Shift+J/K select more (⌘-click or Shift-click with the mouse); then e, s, t, u and 1–5 act on all selected · Esc clears`}><Icon name="Info" className="size-3" /></span>
      </div>
      )}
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
      {grouping === "projects" && !groups.length && <p className="px-3 py-2 text-xs text-muted-foreground">{activeFilters ? "No matching threads." : "No threads yet."}</p>}
      {grouping === "triage" && drag.dragging && <div className="jf-unfile" {...{ [DROP_ATTR]: ACTIVE_DROP }}>Unfile · automatic sections</div>}
      {grouping === "triage" && <MissingLanesHint sections={sections} pinned={state?.laneSections ?? {}} />}
      {groups.map((group) => {
        if (group.id === "flat") {
          return group.threads.length > 0 ? group.threads.map((thread) => renderRow(thread, group, 0)) : (
            <p key={group.id} className="px-3 py-2 text-xs text-muted-foreground">
              {activeFilters ? "No matching threads." : "No threads yet."}
            </p>
          );
        }
        const keepEmpty =
          group.id === "needs-me" || group.id === "now" || group.id.startsWith("smart:") || group.id.startsWith("section:") || group.firstUserGroup;
        if (group.threads.length === 0 && !keepEmpty) return null;
        const collapsed = shown || group.id.startsWith("smart:") ? false : isCollapsed(group.id);
        const limit = expanded[group.id] ? Infinity : (group.limit ?? Infinity);
        return (
          <section
            key={group.id}
            {...(group.section ? { [DROP_ATTR]: sectionKey(group.section.id), [SECTION_ATTR]: sectionKey(group.section.id) } : {})}
            className={cn(
              "relative rounded-md transition-colors",
              drag.dragging && drag.dragging.over === (group.section ? sectionKey(group.section.id) : undefined) && "bg-accent/70 ring-1 ring-ring/40",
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
              <div className="jf-sections-divider group/divider mx-2 mt-6 flex items-center gap-2 text-[length:var(--jf-text-2xs)] font-medium uppercase tracking-wider text-muted-foreground/70">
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
              attention={group.attention}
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
                  if (flat) return [renderRow(thread, group, 0)];
                  const under = shown ? subthreadRows(thread.id, subthreads, () => false, shown) : subthreadRows(thread.id, subthreads, isFolded);
                  // A row in Now only for a subthread folded away under it says why itself,
                  // in the subthread's words (its conductor headline, if it has one).
                  const via = group.id === "now" || group.id === "moving" ? surfacedBy.get(thread.id) : undefined;
                  const hidden = !shown && state && !attentionNeeded(assess(thread)) && subthreads.has(thread.id)
                    ? trees.get(thread.id)?.find((child) => attentionNeeded(assess(child)) && !under.some((r) => r.thread.id === child.id)) : undefined;
                  const borrowed = hidden && state ? entryFor(sidebarNowThread(hidden, false), state, now)
                    : via && !nowEntries.has(thread.id) && !under.some((row) => row.thread.id === via.thread.id) ? via : undefined;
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
      {bulkDialog === "snooze" && selectedIds.length > 0 ? (
        <SnoozeDialog
          threadId={selectedIds[0]!}
          threadIds={selectedIds}
          open
          onOpenChange={(open) => (open ? undefined : setBulkDialog(null))}
          onDone={clearSelection}
        />
      ) : null}
      {bulkDialog === "tag" && selectedIds.length > 0 ? (
        <BulkTagDialog
          threadIds={selectedIds}
          tagsOf={(threadId) => tags[threadId] ?? NO_TAGS}
          knownTags={knownTags}
          onClose={() => setBulkDialog(null)}
          onDone={clearSelection}
        />
      ) : null}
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
