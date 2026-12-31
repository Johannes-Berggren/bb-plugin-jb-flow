// One row of the Triage thread list, and the group headers between rows.
import type { Assessment } from "./assessment";
import type { WorkspaceColor, WorkspaceState } from "./workspaces";
import { memo, useContext } from "react";
import { toast } from "sonner";
import type { KeyboardEvent, MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent, ReactNode } from "react";
import { ThreadTitle, useRpc, useSdk, experimental_useSidebarThreadSplit as useSidebarThreadSplit, useSidebarThreadShortcut } from "@get-bb/plugin-sdk/app";
import type { PluginSidebarProject, PluginSidebarSection, PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import { useBranchPr } from "./branch-pr";
import { machineLabel } from "./triage-model";
import type { FlowState, rpcContract } from "./server";
import { useSidebarThreadActions } from "./thread-actions";
import { PR_TONE, StatusIcon, ThreadHoverPreview, attentionLabel, duration, rowStatus, runInfo, threadPrs, worstPr } from "./ui-extras";
import { formatDue, formatWhen } from "./when";
import { type Lane } from "./lanes";
import { DUE_NOW_MS, sidebarPrReason } from "./now-model";
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuLabel, ContextMenuSeparator, ContextMenuShortcut, ContextMenuSub, ContextMenuSubContent, ContextMenuSubTrigger, ContextMenuTrigger } from "@/components/ui/context-menu";
import { Glyph } from "@/components/ui/glyph";
import type { GlyphName } from "@/components/ui/glyph";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import { tone } from "./tone";
import { DragContext } from "./drag";
import { replyQueued, type Blocker } from "./needs-me";
import { ago } from "./palette-model";
import { arrowAction } from "./subthreads";

// The machine name without its owner, shared with the Triage model.
export { machineLabel };
/** The row after this one (or before, at the end), to keep focus on after this row moves away. */
function neighbourRowId(row: HTMLElement): string | null {
  const rows = Array.from(document.querySelectorAll<HTMLElement>("[data-jb-flow-row]"));
  const index = rows.indexOf(row);
  return (rows[index + 1] ?? rows[index - 1])?.dataset.jbFlowRow ?? null;
}

/** Focuses the nearest row above this one that shows `threadId`: a subthread's parent. */
function focusRowAbove(row: HTMLElement, threadId: string) {
  const rows = Array.from(document.querySelectorAll<HTMLElement>("[data-jb-flow-row]"));
  for (let index = rows.indexOf(row) - 1; index >= 0; index--) {
    if (rows[index]!.dataset.jbFlowRow === threadId) return rows[index]!.focus();
  }
}

/** Focuses a row once the list has re-rendered. */
function focusRowSoon(threadId: string | null) {
  if (threadId === null) return;
  window.setTimeout(() => {
    document.querySelector<HTMLElement>(`[data-jb-flow-row="${CSS.escape(threadId)}"]`)?.focus();
  }, 150);
}

// --- triage thread list ----------------------------------------------------------

export type Group = {
  id: string;
  title: string;
  threads: PluginSidebarThread[];
  /** What the header counts when it isn't the rows, e.g. a filter's matches including subthreads. */
  count?: number;
  defaultCollapsed?: boolean;
  limit?: number;
  action?: { label: string; run: () => void };
  hint?: string;
  dynamic?: { glyph: GlyphName; tone: string };
  /** First of your own sections: draws the "Your sections" divider above it. */
  firstUserGroup?: boolean;
  /** Your section, but the plugin also files matching threads into it. */
  auto?: boolean;
  /** Your section behind this group (null = return to automatic sorting). */
  section?: { id: string | null; name: string; isLane: boolean };
  /** A project header for the whole workspace or just its unfiled threads. */
  project?: { id: string; name: string };
  attention?: number;
};

/**
 * Rows are memoized, so the list's clock tick and plugin state refreshes redraw
 * only the rows whose data changed. Props compare by value: the state arrives
 * as fresh objects on every refresh. Callbacks don't compare; the list passes
 * ones that read its latest state when called.
 */
export const ThreadRow = memo(ThreadRowView, sameRowProps);

function sameData(a: unknown, b: unknown, depth = 0): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a === "function" && typeof b === "function") return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null || depth > 4) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length && keys.every((key) => sameData(left[key], right[key], depth + 1));
}

function sameRowProps(before: ThreadRowProps, after: ThreadRowProps): boolean {
  const keys = Object.keys(after) as (keyof ThreadRowProps)[];
  if (keys.length !== Object.keys(before).length) return false;
  return keys.every((key) => {
    if (key === "now") {
      // Only a run timer, a due date and the detail line's last activity read the clock.
      const timed = after.thread.status === "active" || after.thread.status === "starting" || after.due !== undefined || after.details !== undefined;
      return !timed || before.now === after.now;
    }
    return sameData(before[key], after[key]);
  });
}

type ThreadRowProps = Parameters<typeof ThreadRowView>[0];

function ThreadRowView({
  thread,
  project,
  details,
  active,
  tags,
  snoozeUntil,
  watching,
  createdPrs,
  running,
  assessment,
  attentionChildId,
  evidence,
  now,
  lanes,
  otherSections,
  onNavigate,
  onSnooze,
  onUnsnooze,
  onTag,
  onRename,
  onNewSection,
  machine,
  workspaceState, onWorkspace, workspaceTag,
  focused,
  onToggleFocus,
  reason,
  due,
  onSetDue,
  depth = 0,
  subthreads,
  selected = false,
  selectionSize = 0,
  selecting = false,
  onSelect,
  onSelectionKey,
  selectionMenu,
  dragThreadIds,
}: {
  thread: PluginSidebarThread;
  assessment?: Assessment;
  attentionChildId?: string;
  evidence?: NonNullable<FlowState["replies"]>[string];
  /** Part of the list's multi-row selection. */
  selected?: boolean;
  /** How many rows are selected. With any, the row keys and a selected row's menu act on all of them. */
  selectionSize?: number;
  /** Touch selection mode: a tap selects instead of opening. */
  selecting?: boolean;
  /**
   * ⌘ or Ctrl-click and x toggle the row, Shift-click selects up to it, Shift+J/K
   * extend the selection down or up, and the menu's Select starts selecting.
   */
  onSelect?: (how: "toggle" | "range" | "down" | "up" | "start") => void;
  /** A row key while rows are selected: true when the selection took it. */
  onSelectionKey?: (key: string) => boolean;
  /** The bulk actions, for the menu of a row in a selection of several. */
  selectionMenu?: () => ReactNode;
  /** On a selected row: every selected thread, in list order, for a drag onto a composer. */
  dragThreadIds?: readonly string[];
  /** How far under a top-level row this subthread sits (0 for a row of its own). */
  depth?: number;
  /** When it has subthreads: how many (at any depth), whether they're folded away, and whether one needs you or runs. */
  subthreads?: { count: number; folded: boolean; tone: "needs" | "running" | null; onToggle: () => void };
  /** Marked as Focus. */
  focused: boolean;
  /** Missing when Now and Focus is turned off. */
  onToggleFocus: (() => void) | undefined;
  /** Why the row needs attention or is waiting. */
  reason: { text: string; urgent: boolean; detail?: string; showPr?: boolean; blocker?: Blocker } | undefined;
  /** This thread's deadline, if it has one. */
  due: FlowState["due"][string] | undefined;
  /** Missing when Now and Focus is turned off. */
  onSetDue: (() => void) | undefined;
  workspaceState: WorkspaceState;
  /** Its workspace's name and color, where rows of several workspaces are listed together (the All tab).
   *  null keeps the dot's room in such a list for a row without a colored workspace. */
  workspaceTag?: { name: string; color: WorkspaceColor } | null | undefined;
  onWorkspace: (workspaceId: string | null, automatic: boolean) => void;
  project: PluginSidebarProject | undefined;
  /**
   * The rowDetails setting: a second line with the reason, the project (when the
   * list mixes projects), last activity, the PR and tags. Undefined keeps the compact row.
   */
  details?: { project: boolean };
  machine: string | null;
  active: boolean;
  tags: readonly string[];
  snoozeUntil: number | undefined;
  watching: FlowState["watching"][string] | undefined;
  createdPrs: FlowState["threadPrs"][string] | undefined;
  running: FlowState["running"][string] | undefined;
  now: number;
  lanes: readonly Lane[];
  otherSections: readonly PluginSidebarSection[];
  onNavigate: () => void;
  onSnooze: () => void;
  onUnsnooze: () => void;
  onTag: () => void;
  onRename: () => void;
  /** Asks for a name, creates the section and moves this thread into it. */
  onNewSection: () => void;
}) {
  const actions = useSidebarThreadActions();
  const sdk = useSdk();
  const split = useSidebarThreadSplit(thread.id, dragThreadIds && dragThreadIds.length > 1 ? { dragThreadIds } : undefined);
  const drag = useContext(DragContext);
  const moveTo = (sectionId: string | null) => {
    void sdk.threads.update({ threadId: thread.id, sectionId });
  };
  const copy = (text: string) => {
    void navigator.clipboard.writeText(text);
  };
  const shortcut = useSidebarThreadShortcut(thread.id);
  const busy = thread.status === "active" || thread.status === "starting";
  const pullRequest = useBranchPr(thread.environment?.id);
  const prs = threadPrs(createdPrs, pullRequest);
  const run = busy ? runInfo(running, now) : null;
  const status = assessment?.kind === "reply" ? { glyph: "question" as const, tone: tone("needs"), label: assessment.reason }
    : assessment?.kind === "stuck" ? { glyph: "alert" as const, tone: tone("failed"), label: assessment.reason }
    : rowStatus(thread, busy, watching, prs, run, reason?.blocker);
  const openPrs = prs.filter((pr) => pr.state === "open" || pr.state === "draft");
  const worst = worstPr(openPrs.length ? openPrs : prs);
  const rpc = useRpc<typeof rpcContract>();
  const correct = (value: "reply" | "done" | null) => {
    if (evidence) void rpc.call("correct_reply", { threadId: thread.id, hash: evidence.hash, at: evidence.at, value })
      .catch((cause) => toast.error(cause instanceof Error ? cause.message : "Couldn’t update this reply"));
  };
  // A pending interaction can block even a thread that still reports a running turn.
  const blocked = thread.hasPendingInteraction || thread.indicator === "waiting-for-input" || thread.status === "error" || thread.queuedWork === "failed" || thread.indicator === "unread-error";
  const branchReason = pullRequest && ["open", "draft"].includes(pullRequest.state) && !busy && thread.status !== "stopping" &&
    !replyQueued(thread) && snoozeUntil === undefined ? sidebarPrReason(pullRequest.attention) : undefined;
  const reasonChip = run && !blocked && !attentionChildId ? undefined : reason ??
    (branchReason ? { text: branchReason, urgent: false, detail: pullRequest?.title } : undefined);
  // With the detail line on, the PR moves into it with its state, unless the reason already says it.
  const prReason = worst ? sidebarPrReason(worst.attention) : undefined;
  const prDetail = worst
    ? `#${worst.number}${prReason && reasonChip?.text.includes(prReason) ? "" : ` ${attentionLabel(worst.attention)}`}${prs.length > 1 ? ` +${prs.length - 1}` : ""}`
    : null;
  const openWorst = (event: ReactMouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    if (worst) window.open(worst.url, "_blank", "noopener");
  };
  // reason · project · last activity · PR · tags, each part only when there is one.
  const detailParts: { key: string; node: ReactNode }[] = details
    ? [
        ...(reasonChip
          ? [{ key: "reason", node: (
              <span data-jb-flow-reason="" title={reasonChip.detail ?? reasonChip.text} className={cn(reasonChip.urgent && "jf-row-reason-urgent")}>
                {reasonChip.text}
              </span>
            ) }]
          : []),
        ...(details.project && project ? [{ key: "project", node: project.name }] : []),
        { key: "ago", node: ago(thread.updatedAt, now) },
        ...(prDetail && worst
          ? [{ key: "pr", node: (
              <button type="button" tabIndex={-1} onClick={openWorst}
                title={prs.map((pr) => `${pr.repo}#${pr.number} · ${attentionLabel(pr.attention)} · ${pr.title}`).join("\n")}
                className={cn("hover:underline", PR_TONE[worst.attention])}>
                {prDetail}
              </button>
            ) }]
          : []),
        ...tags.map((tag) => ({ key: `tag:${tag}`, node: `#${tag}` })),
      ]
    : [];

  const onKeyDown = (event: KeyboardEvent<HTMLAnchorElement>) => {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    if (onSelect && (event.key === "x" || (event.shiftKey && (event.key === "J" || event.key === "K")))) {
      event.preventDefault();
      onSelect(event.key === "x" ? "toggle" : event.key === "J" ? "down" : "up");
      return;
    }
    if (selectionSize > 0 && onSelectionKey?.(event.key)) {
      event.preventDefault();
      return;
    }
    const lane = lanes.find((candidate) => candidate.key === event.key);
    if (lane) {
      event.preventDefault();
      // The row leaves its place; keep the keyboard on the list (inbox style).
      const next = neighbourRowId(event.currentTarget);
      void sdk.threads
        .update({ threadId: thread.id, sectionId: lane.sectionId })
        .then(() => focusRowSoon(next));
    } else if (event.key === "e") {
      event.preventDefault();
      // A clicked row keeps the keyboard, so a stray "e" typed before clicking into the composer
      // would archive the thread. Pinned threads are the ones people keep working in: no single key archives them.
      if (thread.isPinned) {
        toast("Pinned threads aren't archived with E. Unpin it first, or archive from the right-click menu.");
        return;
      }
      focusRowSoon(neighbourRowId(event.currentTarget));
      actions.archive(thread.id);
    } else if (event.key === "s") {
      event.preventDefault();
      onSnooze();
    } else if (event.key === "t") {
      event.preventDefault();
      onTag();
    } else if (event.key === "f" && onToggleFocus) {
      event.preventDefault();
      onToggleFocus();
    } else if (event.key === "d" && onSetDue) {
      event.preventDefault();
      onSetDue();
    } else if (event.key === "u") {
      event.preventDefault();
      void actions.setRead(thread.id, thread.isUnread);
    } else if ((subthreads || depth > 0) && (event.key === "ArrowLeft" || event.key === "ArrowRight")) {
      event.preventDefault();
      const action = arrowAction(event.key, { subthreads, hasParent: depth > 0 && thread.parentThreadId !== null });
      if (action === "parent") focusRowAbove(event.currentTarget, thread.parentThreadId!);
      else if (action !== null) subthreads?.onToggle();
    } else if (event.key === "j" || event.key === "k") {
      event.preventDefault();
      const rows = Array.from(
        document.querySelectorAll<HTMLAnchorElement>("[data-jb-flow-row]"),
      );
      const index = rows.indexOf(event.currentTarget);
      rows[index + (event.key === "j" ? 1 : -1)]?.focus();
    }
  };

  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <ThreadHoverPreview
          thread={thread}
          projectName={project?.name ?? null}
          machineName={machine ? machineLabel(machine) : null}
          sectionName={[...lanes.map((lane) => ({ id: lane.sectionId, name: lane.title })), ...otherSections].find((section) => section.id === thread.sectionId)?.name ?? null}
          status={status}
          tags={tags}
          prs={prs}
          watching={watching}
          snoozeUntil={snoozeUntil}
          dueDetail={due ? `${formatDue(due.at)}${due.reason ? `: ${due.reason}` : ""}${due.source === "agent" ? " (set by the agent)" : ""}` : null}
        >
        <a
          href={thread.href}
          {...split.splitProps}
          onPointerDown={(event) => {
            // A finger gesture on the row scrolls the sidebar. Touch users can move threads from the menu.
            if (event.pointerType === "touch") return;
            split.splitProps.onPointerDown?.(event);
            drag.start(thread, event);
          }}
          data-jb-flow-row={thread.id}
          data-jf-color={workspaceTag?.color}
          data-sidebar-thread-shortcut-target=""
          aria-current={active ? "page" : undefined}
          aria-keyshortcuts={shortcut?.ariaKeyshortcuts}
          onClick={(event) => {
            if (event.button !== 0) return;
            if (onSelect && (event.metaKey || event.ctrlKey || event.shiftKey)) {
              event.preventDefault();
              onSelect(event.shiftKey ? "range" : "toggle");
              return;
            }
            if (event.metaKey || event.ctrlKey || event.shiftKey) return;
            event.preventDefault();
            if (selecting && onSelect) {
              onSelect("toggle");
              return;
            }
            actions.open(thread.id);
            onNavigate();
          }}
          onKeyDown={onKeyDown}
          data-jf-selected={selected ? "true" : undefined}
          aria-description={selected ? "Selected" : undefined}
          className={cn(
            "jf-thread-row group relative flex h-8 items-center gap-2 rounded-md pl-6 pr-2 text-sm outline-none",
            "hover:bg-accent focus-visible:bg-accent focus-visible:ring-1 focus-visible:ring-ring",
            active && "bg-accent",
            selected && "jf-thread-row-selected",
          )}
          style={{
            opacity: drag.dragging?.threadId === thread.id ? 0.4 : 1,
            // A margin, not padding, so it indents the same with and without the restyle.
            ...(depth > 0 ? { marginLeft: `${depth}rem` } : {}),
          }}
          {...(depth > 0 ? { "data-jb-flow-subthread": "" } : {})}
        >
          {subthreads ? (
            <button
              type="button"
              tabIndex={-1}
              aria-expanded={!subthreads.folded}
              aria-label={subthreads.folded ? "Show subthreads" : "Hide subthreads"}
              title={`${subthreads.folded ? "Show" : "Hide"} ${subthreads.count} subthread${subthreads.count === 1 ? "" : "s"} (← →)`}
              onPointerDown={(event) => event.stopPropagation()}
              onClick={(event) => {
                event.preventDefault();
                event.stopPropagation();
                subthreads.onToggle();
              }}
              className="absolute left-0.5 top-1/2 flex size-4 -translate-y-1/2 items-center justify-center rounded text-muted-foreground hover:bg-background hover:text-foreground"
            >
              <Icon name={subthreads.folded ? "ChevronRight" : "ChevronDown"} className="size-3" />
            </button>
          ) : null}
          <StatusIcon status={status} />
          {workspaceTag ? (
            <i role="img" className="jf-workspace-color-dot" aria-label={`Workspace: ${workspaceTag.name}`} title={workspaceTag.name} />
          ) : workspaceTag === null ? (
            <i className="jf-workspace-dot-slot" aria-hidden="true" />
          ) : null}
          <span className="jf-row-copy">
            <span data-jb-flow-row-title="" className={cn("block truncate", thread.isUnread && "font-semibold")}>
              <ThreadTitle threadId={thread.id} />
            </span>
            {details ? (
              <span data-jb-flow-details="" className="jf-row-reason block truncate">
                {detailParts.map((part, index) => (
                  <span key={part.key}>
                    {index > 0 ? " · " : null}
                    {part.node}
                  </span>
                ))}
              </span>
            ) : reasonChip && (
              <span data-jb-flow-reason="" title={reasonChip.detail ?? reasonChip.text}
                className={cn("jf-row-reason block truncate", reasonChip.urgent && "jf-row-reason-urgent")}>
                {reasonChip.text}
              </span>
            )}
          </span>
          {attentionChildId && (
            <button type="button" title="Open the subthread needing attention" aria-label="Open the subthread needing attention"
              className={cn("shrink-0 rounded p-1 hover:bg-background", tone("needs"))}
              onPointerDown={(event) => event.stopPropagation()}
              onKeyDown={(event) => event.stopPropagation()}
              onClick={(event) => {
                event.stopPropagation();
                event.preventDefault();
                actions.open(attentionChildId);
                onNavigate();
              }}>
              <Icon name="ArrowUpRight" className="size-3.5" />
            </button>
          )}
          {subthreads?.folded ? (
            <span
              data-jb-flow-subthread-count=""
              title={`${subthreads.count} subthread${subthreads.count === 1 ? "" : "s"}${subthreads.tone === "needs" ? ", one needs you" : subthreads.tone === "running" ? ", running" : ""}`}
              className={cn(
                "flex shrink-0 items-center gap-0.5 text-[length:var(--jf-text-2xs)] tabular-nums",
                subthreads.tone === "needs" ? cn("font-medium", tone("needs")) : subthreads.tone === "running" ? tone("running") : "text-muted-foreground",
              )}
            >
              <Icon name="CornerDownRight" fallback="ChevronRight" className="size-3" />
              {subthreads.count}
            </span>
          ) : null}
          {run && !reasonChip ? (
            <span className={cn("shrink-0 text-[length:var(--jf-text-2xs)] tabular-nums", run.stuck ? cn("font-medium", tone("needs")) : tone("running"))}>
              {run.stuck ? `quiet ${duration(run.silent)}` : duration(run.elapsed)}
            </span>
          ) : null}
          {due && !reasonChip ? (
            <span className={cn("shrink-0 text-[length:var(--jf-text-2xs)] tabular-nums", due.at - now <= DUE_NOW_MS ? cn("font-medium", tone("needs")) : "text-muted-foreground")}>
              {formatDue(due.at, new Date(now))}
            </span>
          ) : null}
          {worst && !details && (!reason || reason.showPr) ? (
            <button
              type="button"
              tabIndex={-1}
              onClick={(event) => {
                event.preventDefault();
                event.stopPropagation();
                window.open(worst.url, "_blank", "noopener");
              }}
              title={prs.map((pr) => `${pr.repo}#${pr.number} · ${attentionLabel(pr.attention)} · ${pr.title}`).join("\n")}
              className={cn("shrink-0 text-[length:var(--jf-text-2xs)] tabular-nums hover:underline", PR_TONE[worst.attention])}
            >
              {prs.length === 1 ? `#${worst.number}` : `${prs.length} PRs`}
            </button>
          ) : null}
          {snoozeUntil !== undefined ? (
            <span className="shrink-0 text-[length:var(--jf-text-2xs)] text-muted-foreground">
              {formatWhen(snoozeUntil)}
            </span>
          ) : shortcut ? (
            <span className="shrink-0 text-[length:var(--jf-text-2xs)] text-muted-foreground">
              {shortcut.label}
            </span>
          ) : null}
          {/* Last, so every title starts on the same edge. */}
          {focused ? (
            <span role="img" aria-label="In Focus" title="In Focus" className="shrink-0">
              <Glyph name="star" className={cn("size-3", tone("accent"))} />
            </span>
          ) : null}
        </a>
        </ThreadHoverPreview>
      </ContextMenuTrigger>
      <ContextMenuContent className="w-56">
        {selected && selectionSize > 1 && selectionMenu ? (
          selectionMenu()
        ) : (
          <>
            <ContextMenuItem
              onSelect={() => {
                actions.open(thread.id);
                onNavigate();
              }}
            >
              <Icon name="MessageSquare" className="size-4" /> Open
            </ContextMenuItem>
            <ContextMenuItem
              disabled={!split.isAvailable}
              onSelect={() => {
                actions.open(thread.id, { split: true });
                onNavigate();
              }}
            >
              <Icon name="Columns2" className="size-4" /> Open in split view
            </ContextMenuItem>
            {onSelect ? (
              <ContextMenuItem onSelect={() => onSelect(selected ? "toggle" : "start")}>
                <Icon name={selected ? "X" : "Check"} className="size-4" /> {selected ? "Deselect" : "Select"}
                <ContextMenuShortcut>X</ContextMenuShortcut>
              </ContextMenuItem>
            ) : null}
            <ContextMenuSub>
              <ContextMenuSubTrigger><Icon name="Info" className="size-4" /> Thread details</ContextMenuSubTrigger>
              <ContextMenuSubContent className="max-w-72">
                <ContextMenuLabel>{reasonChip?.detail ?? status.label}</ContextMenuLabel>
                {project && <ContextMenuLabel>{project.name}</ContextMenuLabel>}
                {machine && <ContextMenuLabel>{machineLabel(machine)}</ContextMenuLabel>}
                {thread.environment?.branchName && <ContextMenuLabel>{thread.environment.branchName}</ContextMenuLabel>}
                {tags.length > 0 && <ContextMenuLabel>{tags.map((tag) => `#${tag}`).join(" · ")}</ContextMenuLabel>}
                {prs.map((pr) => <ContextMenuItem key={pr.url} onSelect={() => window.open(pr.url, "_blank", "noopener")}>
                  #{pr.number} · {pr.title}
                </ContextMenuItem>)}
              </ContextMenuSubContent>
            </ContextMenuSub>
            {assessment && <ContextMenuSub>
              <ContextMenuSubTrigger><Icon name="Info" className="size-4" /> Why it’s here</ContextMenuSubTrigger>
              <ContextMenuSubContent className="max-w-72">
                <ContextMenuLabel>{assessment.reason}</ContextMenuLabel>
                {evidence && thread.status === "idle" && !blocked && thread.queuedWork === "none" && <>
                  <ContextMenuItem onSelect={() => correct("reply")}>Needs my reply</ContextMenuItem>
                  <ContextMenuItem disabled={assessment.kind === "waiting" || !!reason?.blocker || openPrs.length > 0}
                    onSelect={() => correct("done")}>Mark reply done</ContextMenuItem>
                  {evidence.correction && <ContextMenuItem onSelect={() => correct(null)}>Restore automatic status</ContextMenuItem>}
                </>}
              </ContextMenuSubContent>
            </ContextMenuSub>}
            {busy ? (
              <ContextMenuItem onSelect={() => void rpc.call("thread_stop", { threadId: thread.id })}>
                <Icon name="Square" className="size-4" /> Stop run{run?.stuck ? ` (silent ${duration(run.silent)})` : ""}
              </ContextMenuItem>
            ) : null}
            {openPrs.length > 0 ? (
              <ContextMenuItem onSelect={() => void rpc.call("thread_watch_ci", { threadId: thread.id })}>
                <Glyph name="hourglass" className="size-4" /> Watch CI ({openPrs.length} open PR{openPrs.length === 1 ? "" : "s"})
              </ContextMenuItem>
            ) : null}
            <ContextMenuSeparator />
            {onToggleFocus ? (
              <ContextMenuItem onSelect={onToggleFocus}>
                <Glyph name="star" className="size-4" />
                {focused ? "Remove from Focus" : "Add to Focus"}
              </ContextMenuItem>
            ) : null}
            {onSetDue ? (
              <ContextMenuItem onSelect={onSetDue}>
                <Glyph name="alarm" className="size-4" />
                {due ? "Change due date…" : "Set due date…"}
              </ContextMenuItem>
            ) : null}
            <ContextMenuItem
              onSelect={() => void actions.setPinned(thread.id, !thread.isPinned)}
            >
              <Icon name={thread.isPinned ? "PinOff" : "Pin"} className="size-4" />
              {thread.isPinned ? "Unpin" : "Pin"}
            </ContextMenuItem>
            <ContextMenuItem
              onSelect={() => void actions.setRead(thread.id, thread.isUnread)}
            >
              <Icon
                name={thread.isUnread ? "MailOpen" : "Mail"}
                className="size-4"
              />
              {thread.isUnread ? "Mark as read" : "Mark as unread"}
              <ContextMenuShortcut>U</ContextMenuShortcut>
            </ContextMenuItem>
            <ContextMenuItem onSelect={onRename}>
              <Glyph name="pencil" className="size-4" /> Rename…
            </ContextMenuItem>
            <ContextMenuSeparator />
            <ContextMenuSub>
              <ContextMenuSubTrigger><Icon name="Folder" className="size-4" /> Move to workspace</ContextMenuSubTrigger>
              <ContextMenuSubContent className="w-52">
                <ContextMenuItem onSelect={() => onWorkspace(null, true)}>Automatic</ContextMenuItem>
                {workspaceState.workspaces.map((workspace) => <ContextMenuItem key={workspace.id} onSelect={() => onWorkspace(workspace.id, false)}>{workspace.name}</ContextMenuItem>)}
                <ContextMenuItem onSelect={() => onWorkspace(null, false)}>No workspace</ContextMenuItem>
              </ContextMenuSubContent>
            </ContextMenuSub>
            <ContextMenuSub>
              <ContextMenuSubTrigger>
                <Glyph name="folderMove" className="size-4" /> Move to
              </ContextMenuSubTrigger>
              <ContextMenuSubContent className="w-52">
                {lanes.map((lane) => (
                  <ContextMenuItem
                    key={lane.id}
                    disabled={thread.sectionId === lane.sectionId}
                    onSelect={() => moveTo(lane.sectionId)}
                  >
                    {lane.title}
                    <ContextMenuShortcut>{lane.key}</ContextMenuShortcut>
                  </ContextMenuItem>
                ))}
                {otherSections.length > 0 ? <ContextMenuSeparator /> : null}
                {otherSections.map((section) => (
                  <ContextMenuItem
                    key={section.id}
                    disabled={thread.sectionId === section.id}
                    onSelect={() => moveTo(section.id)}
                  >
                    {section.name}
                  </ContextMenuItem>
                ))}
                <ContextMenuSeparator />
                <ContextMenuItem onSelect={onNewSection}>
                  <Icon name="Plus" className="size-4" /> New section…
                </ContextMenuItem>
              </ContextMenuSubContent>
            </ContextMenuSub>
            {snoozeUntil !== undefined ? (
              <ContextMenuItem onSelect={onUnsnooze}>
                <Glyph name="alarm" className="size-4" /> Wake now
              </ContextMenuItem>
            ) : null}
            <ContextMenuItem onSelect={onSnooze}>
              <Glyph name="alarm" className="size-4" />{" "}
              {snoozeUntil !== undefined ? "Change snooze…" : "Snooze…"}
              <ContextMenuShortcut>S</ContextMenuShortcut>
            </ContextMenuItem>
            <ContextMenuItem onSelect={onTag}>
              <Glyph name="tag" className="size-4" /> Tags…
              <ContextMenuShortcut>T</ContextMenuShortcut>
            </ContextMenuItem>
            <ContextMenuSeparator />
            <ContextMenuItem
              onSelect={() =>
                copy(new URL(thread.href, window.location.origin).toString())
              }
            >
              <Icon name="Link" className="size-4" /> Copy link
            </ContextMenuItem>
            <ContextMenuItem onSelect={() => copy(thread.id)}>
              <Icon name="Copy" className="size-4" /> Copy thread ID
            </ContextMenuItem>
            <ContextMenuSeparator />
            <ContextMenuItem onSelect={() => actions.archive(thread.id)}>
              <Icon name="Archive" className="size-4" /> Archive
              <ContextMenuShortcut>E</ContextMenuShortcut>
            </ContextMenuItem>
            <ContextMenuItem
              className="text-destructive focus:text-destructive"
              onSelect={() => actions.requestDelete(thread.id)}
            >
              <Icon name="Trash2" className="size-4" /> Delete…
            </ContextMenuItem>
          </>
        )}
      </ContextMenuContent>
    </ContextMenu>
  );
}

export function GroupHeader({
  title,
  count,
  attention,
  collapsed,
  onToggle,
  action,
  hint,
  dynamic,
  menu,
  onDragStart,
  auto,
}: {
  title: string;
  count: number;
  attention?: number;
  collapsed: boolean;
  onToggle: () => void;
  action?: { label: string; run: () => void };
  /** Shown on hover only, e.g. the lane's move key. */
  hint?: string;
  /** Computed group (not a section you made): accent styling. */
  dynamic?: { glyph: GlyphName; tone: string };
  /** Right-click menu items for this group. */
  menu?: ReactNode;
  /** Makes the header draggable to reorder sections. */
  onDragStart?: (event: ReactPointerEvent<HTMLElement>) => void;
  auto?: boolean;
}) {
  const header = (
    <div data-jb-flow-section-header="" onPointerDown={onDragStart} className="group/header flex w-full items-center gap-1 px-2 pb-1.5 pt-5 text-xs font-medium text-muted-foreground">
      <button type="button" onClick={onToggle} aria-expanded={!collapsed} className="flex min-w-0 flex-1 items-center gap-1.5 hover:text-foreground">
        {dynamic ? (
          <Glyph name={dynamic.glyph} className={cn("size-3.5", dynamic.tone)} />
        ) : (
          <Icon name={collapsed ? "ChevronRight" : "ChevronDown"} className="size-3" />
        )}
        <span className={cn("truncate", dynamic && "text-foreground")}>{title}</span>
        {auto ? (
          <span
            title="Fills itself: unfiled threads whose agent is waiting on someone else, or whose open PRs all wait on a reviewer. Threads you move here stay."
            className="jf-section-tag"
          >
            auto
          </span>
        ) : null}
        {hint ? (
          <kbd className="jf-kbd opacity-0 group-hover/header:opacity-100">{hint}</kbd>
        ) : null}
      </button>
      {action ? (
        <button type="button" onClick={action.run} className="jf-group-action rounded px-1 text-[length:var(--jf-text-xs)] text-foreground/70 opacity-0 hover:bg-accent hover:text-foreground group-hover/header:opacity-100">
          {action.label}
        </button>
      ) : null}
      {attention ? <span className={cn("tabular-nums", tone("needs"))} title="Needs attention">{attention} alert{attention === 1 ? "" : "s"}</span> : null}
      <span className="tabular-nums">{count}</span>
    </div>
  );
  if (!menu) return header;
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>{header}</ContextMenuTrigger>
      <ContextMenuContent className="w-56">{menu}</ContextMenuContent>
    </ContextMenu>
  );
}
