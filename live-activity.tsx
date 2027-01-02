import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import {
  useComposer,
  useRpc,
  useSdk,
  useSettings,
  useRealtime,
  useRealtimeConnectionState,
  UrlLink,
  experimental_useSidebarThreads as useSidebarThreads,
} from "@get-bb/plugin-sdk/app";
import { mergeBranchPrs, useBranchPr } from "./branch-pr";
import * as DropdownMenuPrimitive from "@radix-ui/react-dropdown-menu";
import { toast } from "sonner";
import { Icon } from "@/components/ui/icon";
import { tone } from "./tone";
import { usePortalScopeProps } from "@/lib/portal-scope";
import "./live-activity.css";
import { useMonitorCollapse } from "./monitor-collapse";
import type { rpcContract } from "./server";
import type { ThreadStatus } from "./thread-status";
import { statusPrompt } from "./status-prompt";
import { statusAge } from "./status-age";
import { useConductorThreadIds } from "./conductor-client";
import { ThreadControl, useThreadControl } from "./thread-controls";

type Sdk = ReturnType<typeof useSdk>;
// timeline() has two overloads: a full read, and a delta read after a tag. This is the full read's result.
export type ActivityTimeline = Sdk["threads"]["timeline"] extends { (args: never): Promise<infer Full>; (args: never): Promise<unknown> } ? Full : never;
export type ActivityTask = ActivityTimeline["activeBackgroundCommands"][number];
/** A thread's goal (a provider's /goal), from its latest goal event: bb no longer puts it in the timeline. */
export type ActivityGoal = {
  objective: string;
  status: "active" | "blocked" | "budgetLimited" | "complete" | "paused" | "usageLimited";
  tokenBudget: number | null;
  tokensUsed: number;
  timeUsedSeconds: number;
};
export type ActivityData = Pick<ActivityTimeline, "activeBackgroundCommands" | "activeWorkflows" | "rows" | "pendingTodos" | "contextWindowUsage"> & {
  goal: ActivityGoal | null;
};

const GOAL_STATUSES: ReadonlySet<string> = new Set(["active", "blocked", "budgetLimited", "complete", "paused", "usageLimited"]);

/** The goal a `thread/goal/updated` event carries, or null for anything else. */
export function goalOf(row: { type: string; data?: unknown } | undefined): ActivityGoal | null {
  if (row?.type !== "thread/goal/updated") return null;
  const data = row.data as Partial<Record<keyof ActivityGoal, unknown>> | undefined;
  if (!data || typeof data.objective !== "string" || typeof data.status !== "string" || !GOAL_STATUSES.has(data.status)) return null;
  return {
    objective: data.objective,
    status: data.status as ActivityGoal["status"],
    tokenBudget: typeof data.tokenBudget === "number" ? data.tokenBudget : null,
    tokensUsed: typeof data.tokensUsed === "number" ? data.tokensUsed : 0,
    timeUsedSeconds: typeof data.timeUsedSeconds === "number" ? data.timeUsedSeconds : 0,
  };
}
export type ActivityPr = {
  number: number;
  title: string;
  url: string;
  state: string;
  attention: string;
};

function Meter({
  label,
  value,
  max,
  text,
  kind = "plan",
}: {
  label: string;
  value: number;
  max: number;
  text: string;
  kind?: "plan" | "workflow" | "budget" | "context";
}) {
  if (!Number.isFinite(max) || max <= 0 || !Number.isFinite(value) || value < 0)
    return null;
  return (
    <div
      className="jf-live-meter"
      data-kind={kind}
      data-high={value / max >= 0.9}
    >
      <div>
        <span>{label}</span>
        <strong>{text}</strong>
      </div>
      <progress aria-label={label} max={max} value={Math.min(value, max)} />
    </div>
  );
}

function PrLink({ pr }: { pr: ActivityPr }) {
  let safe = false;
  try {
    safe = ["https:", "http:"].includes(new URL(pr.url).protocol);
  } catch {
    /* Invalid links stay inert. */
  }
  if (!safe) return null;
  const label =
    pr.state === "merged"
      ? "Merged"
      : pr.state === "closed"
        ? "Closed"
        : pr.state === "draft"
          ? "Draft"
          : pr.attention === "none"
            ? "Open"
            : pr.attention.replaceAll("_", " ");
  return (
    <UrlLink
      className="jf-live-pr"
      href={pr.url}
      title={pr.title}
      data-state={pr.state}
      data-attention={pr.attention}
    >
      <Icon
        name={pr.state === "merged" ? "GitMerge" : "GitPullRequest"}
        className="size-3.5"
      />
      #{pr.number}
      <span>{label}</span>
    </UrlLink>
  );
}

export function elapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return minutes < 60
    ? `${minutes}m ${seconds % 60}s`
    : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

function useActivity(threadId: string, enabled: boolean) {
  const sdk = useSdk();
  const [result, setResult] = useState<{
    threadId: string;
    data: ActivityData;
    updatedAt: number;
  } | null>(null);
  useEffect(() => {
    if (!enabled) {
      setResult(null);
      return;
    }
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | null = null;
    let inflight = false;
    let again = false;
    const refresh = async () => {
      if (controller.signal.aborted) return;
      if (inflight) {
        again = true;
        return;
      }
      inflight = true;
      try {
        const [timeline, goalRows] = await Promise.all([
          sdk.threads.timeline({
            threadId,
            segmentLimit: "1",
            deferContent: "true",
            includeNestedRows: "false",
            signal: controller.signal,
          }),
          // The latest goal event: set, updated or cleared. A failed read only hides the goal.
          (async () => sdk.threads.events.list({ threadId, types: ["thread/goal/updated", "thread/goal/cleared"], order: "desc", limit: "1", signal: controller.signal }))().catch(() => []),
        ]);
        if (!controller.signal.aborted) {
          setResult({ threadId, data: { ...timeline, goal: goalOf(goalRows[0]) }, updatedAt: Date.now() });
        }
      } catch {
        if (!controller.signal.aborted) {
          setResult(null);
        }
      } finally {
        inflight = false;
        if (again && !controller.signal.aborted) {
          again = false;
          schedule();
        }
      }
    };
    const schedule = () => {
      if (timer || controller.signal.aborted) return;
      timer = setTimeout(() => {
        timer = null;
        void refresh();
      }, 750);
    };
    // One bounded snapshot on mount; subsequent snapshots follow real events.
    const unsubscribe = sdk.subscribe({
      event: "thread:changed",
      threadId,
      callback: schedule,
    });
    const reconnect = sdk.subscribe({
      event: "realtime:connection",
      callback: (event) => {
        if (event.state === "connected") schedule();
      },
    });
    void refresh();
    return () => {
      controller.abort();
      if (timer) clearTimeout(timer);
      unsubscribe();
      reconnect();
    };
  }, [sdk, threadId, enabled]);
  return {
    data: result?.threadId === threadId ? result.data : null,
    updatedAt: result?.updatedAt ?? 0,
  };
}

function useThreadStatus(threadId: string, enabled: boolean, running: boolean) {
  const sdk = useSdk();
  const rpc = useRpc<typeof rpcContract>();
  const [result, setResult] = useState<{
    threadId: string;
    snapshot: ThreadStatus | null;
    stale: boolean;
  } | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let inflight = false;
    let again = false;
    const refresh = async () => {
      if (disposed) return;
      if (inflight) {
        again = true;
        return;
      }
      inflight = true;
      try {
        const snapshot = await rpc.call("thread_status", {
          threadId,
          refresh: !running,
        });
        if (!disposed)
          setResult({
            threadId,
            snapshot: snapshot?.threadId === threadId ? snapshot : null,
            stale: false,
          });
      } catch {
        if (!disposed)
          setResult((previous) => ({
            threadId,
            snapshot:
              previous?.threadId === threadId ? previous.snapshot : null,
            stale: true,
          }));
      } finally {
        inflight = false;
        if (again && !disposed) {
          again = false;
          schedule();
        }
      }
    };
    const schedule = () => {
      if (disposed || timer) return;
      timer = setTimeout(() => {
        timer = undefined;
        void refresh();
      }, 750);
    };
    const unsubscribe = sdk.subscribe({
      event: "thread:changed",
      threadId,
      callback: () => {
        if (!running) schedule();
      },
    });
    const reconnect = sdk.subscribe({
      event: "realtime:connection",
      callback: (event) => {
        if (event.state === "connected") schedule();
      },
    });
    void refresh();
    return () => {
      disposed = true;
      if (timer) clearTimeout(timer);
      unsubscribe();
      reconnect();
    };
  }, [sdk, rpc, threadId, enabled, running]);
  return result?.threadId === threadId ? result : null;
}

function taskKind(task: ActivityTask): string {
  if (
    task.taskType === "local_agent" ||
    task.taskType === "local_subagent" ||
    task.taskType.includes("agent")
  )
    return "Agent";
  if (task.workflowName || task.taskType === "workflow") return "Workflow";
  return "Command";
}

function activityTasks(data: ActivityData): ActivityTask[] {
  return [
    ...new Map(
      [...data.activeBackgroundCommands, ...data.activeWorkflows].map(
        (task) => [task.id, task],
      ),
    ).values(),
  ];
}

function currentAction(data: ActivityData): {
  title: string;
  detail: string | null;
} {
  const work = [...data.rows]
    .reverse()
    .find(
      (row) =>
        row.kind === "work" &&
        row.status === "pending" &&
        (row.workKind === "command" ||
          row.workKind === "tool" ||
          row.workKind === "file-change"),
    );
  if (work?.kind === "work") {
    if (work.workKind === "command")
      return { title: "Running a command", detail: work.command };
    if (work.workKind === "tool")
      return {
        title:
          work.presentation?.title ??
          work.presentation?.label.pending ??
          work.toolName,
        detail: work.presentation?.detail ?? null,
      };
    return { title: "Updating files", detail: null };
  }
  const step = data.pendingTodos?.items.find(
    (item) => item.status === "in_progress",
  );
  return { title: step?.text ?? "Working on your request", detail: null };
}

function Task({ task, now }: { task: ActivityTask; now: number }) {
  const agents = task.workflow?.agents ?? [];
  const done = agents.filter(
    (agent) => agent.state === "done" || agent.state === "skipped",
  ).length;
  return (
    <article className="jf-live-task" data-task-state={task.taskStatus}>
      <div className="jf-live-task-top">
        <span className="jf-live-task-kind">
          <Icon
            name={taskKind(task) === "Agent" ? "UserRoundPlus" : "Terminal"}
            className="size-3.5"
          />
          {taskKind(task)}
        </span>
        <span className="jf-live-task-state">{task.taskStatus}</span>
        <time>{elapsed(now - task.startedAt)}</time>
      </div>
      <div className="jf-live-task-title">{task.description}</div>
      {task.summary && <p className="jf-live-task-update">{task.summary}</p>}
      <div className="jf-live-task-meta">
        {task.model && <span>{task.model}</span>}
        {task.usage && (
          <>
            <span>{task.usage.toolUses.toLocaleString()} tool calls</span>
            <span>{task.usage.totalTokens.toLocaleString()} tokens</span>
          </>
        )}
      </div>
      {agents.length > 0 && (
        <>
          <div className="jf-live-progress-label">
            <span>Workflow steps</span>
            <span>
              {done}/{agents.length} complete
            </span>
          </div>
          <progress
            max={agents.length}
            value={done}
            aria-label={`${task.description}: workflow steps complete`}
          />
          <ul className="jf-live-agents">
            {agents.map((agent) => (
              <li
                key={`${agent.index}:${agent.attempt}`}
                data-state={agent.state}
              >
                <span className="jf-live-step-dot" aria-hidden="true" />
                <div>
                  <strong>{agent.label}</strong>
                  <span>
                    {agent.lastToolSummary ??
                      agent.lastToolName ??
                      agent.phaseTitle ??
                      agent.state}
                  </span>
                </div>
                <span>{agent.state}</span>
              </li>
            ))}
          </ul>
        </>
      )}
      {task.error && <p className="jf-live-task-error">{task.error}</p>}
    </article>
  );
}

/**
 * Everything that will prompt this thread on its own, behind one quiet
 * "Auto-prompt" control: continue after a usage limit (a switch), and each
 * CI/review watch and release wait (untick to stop it).
 */
function AutoPromptMenu({
  autoContinue,
  onToggleAutoContinue,
  watches,
  onCancelWatch,
}: {
  autoContinue: { enabled: boolean; scheduledAt: number | null };
  onToggleAutoContinue: (enabled: boolean) => Promise<void>;
  watches: readonly { kind: "ci" | "release"; key: string; label: string }[];
  onCancelWatch?: (watch: { kind: "ci" | "release"; key: string }) => Promise<void>;
}) {
  const portalScope = usePortalScopeProps();
  const count = (autoContinue.enabled ? 1 : 0) + watches.length;
  const item =
    "relative flex cursor-default select-none items-start gap-2 rounded-sm py-[0.3125rem] pl-7 pr-3 text-xs outline-none focus:bg-state-hover focus:text-foreground data-[disabled]:pointer-events-none data-[disabled]:opacity-50";
  const check = (
    <span className="absolute left-2 top-[0.4rem] flex size-3.5 items-center justify-center">
      <DropdownMenuPrimitive.ItemIndicator>
        <Icon name="Check" className="size-3.5" />
      </DropdownMenuPrimitive.ItemIndicator>
    </span>
  );
  return (
    <DropdownMenuPrimitive.Root>
      <DropdownMenuPrimitive.Trigger asChild>
        <button type="button" className="jf-autoprompt" data-on={count > 0}>
          <Icon name="RefreshCw" className="size-3" />
          Auto-prompt
          <span>{count > 0 ? `· ${count}` : "· off"}</span>
        </button>
      </DropdownMenuPrimitive.Trigger>
      <DropdownMenuPrimitive.Portal>
        <DropdownMenuPrimitive.Content
          {...portalScope}
          align="end"
          sideOffset={6}
          className="z-50 min-w-64 max-w-80 overflow-hidden rounded-md border bg-popover p-1 text-popover-foreground shadow-md"
        >
          <DropdownMenuPrimitive.Label className="px-2 pb-1 pt-1.5 text-[length:var(--jf-text-xs)] text-muted-foreground">
            Prompt this thread automatically
          </DropdownMenuPrimitive.Label>
          <DropdownMenuPrimitive.CheckboxItem
            className={item}
            checked={autoContinue.enabled}
            onSelect={(event) => event.preventDefault()}
            onCheckedChange={(checked) => void onToggleAutoContinue(checked === true)}
          >
            {check}
            <span>
              Continue after a usage limit resets
              {autoContinue.enabled && autoContinue.scheduledAt !== null && (
                <span className="block text-muted-foreground">
                  Queued for {new Date(autoContinue.scheduledAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
                </span>
              )}
            </span>
          </DropdownMenuPrimitive.CheckboxItem>
          {watches.map((watch) => (
            <DropdownMenuPrimitive.CheckboxItem
              key={watch.key}
              className={item}
              checked
              disabled={!onCancelWatch}
              onSelect={(event) => event.preventDefault()}
              onCheckedChange={(checked) => {
                if (!checked && onCancelWatch) void onCancelWatch(watch);
              }}
            >
              {check}
              <span>{watch.kind === "ci" ? `When ${watch.label} report back` : `When the ${watch.label} is out`}</span>
            </DropdownMenuPrimitive.CheckboxItem>
          ))}
          {watches.length === 0 && (
            <p className="px-2 pb-1.5 pt-1 text-[length:var(--jf-text-xs)] text-muted-foreground">No CI or release watches for this thread.</p>
          )}
        </DropdownMenuPrimitive.Content>
      </DropdownMenuPrimitive.Portal>
    </DropdownMenuPrimitive.Root>
  );
}

/** A status report older than this asks to be refreshed. */

export function ActivityCard({
  data,
  running,
  startedAt,
  now,
  updatedAt,
  connected,
  phase = "working",
  prs = [],
  branchPrUrl,
  onClearGoal,
  idleLabel,
  monitor,
  monitorStale = false,
  hasLiveData = true,
  onRequestStatus,
  autoContinue,
  onToggleAutoContinue,
  watches = [],
  onCancelWatch,
}: {
  /** CI/review watches and release waits that will message this thread. */
  watches?: readonly { kind: "ci" | "release"; key: string; label: string }[];
  onCancelWatch?: (watch: { kind: "ci" | "release"; key: string }) => Promise<void>;
  /** Per-thread "continue after a usage-limit reset" (null while loading). */
  autoContinue?: { enabled: boolean; scheduledAt: number | null } | null;
  onToggleAutoContinue?: (enabled: boolean) => Promise<void>;
  idleLabel?: string;
  monitor?: ThreadStatus | null;
  monitorStale?: boolean;
  hasLiveData?: boolean;
  onRequestStatus?: () => Promise<void>;
  data: ActivityData;
  running: boolean;
  startedAt: number | null;
  now: number;
  updatedAt: number;
  connected: boolean;
  phase?: "working" | "waiting" | "stopping";
  prs?: readonly ActivityPr[];
  branchPrUrl?: string;
  onClearGoal?: () => Promise<void>;
}) {
  const shared = useMonitorCollapse();
  const statusOpen = useThreadControl("status");
  const compact = statusOpen !== null;
  // Inside Catch up the card starts collapsed so the thread gets the room; opening it
  // there is for this card only and leaves the device preference alone.
  const cardRef = useRef<HTMLElement>(null);
  const [inCatchUp, setInCatchUp] = useState(false);
  const [catchUpCollapsed, setCatchUpCollapsed] = useState(true);
  useLayoutEffect(() => {
    setInCatchUp(cardRef.current?.closest(".jf-catchup-chat") != null);
  }, []);
  const collapsed = !compact && (inCatchUp ? catchUpCollapsed : shared.collapsed);
  const toggleCollapsed = inCatchUp ? () => setCatchUpCollapsed((value) => !value) : shared.toggle;
  const bodyId = useId();
  const [expanded, setExpanded] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [goalError, setGoalError] = useState<string | null>(null);
  const [requesting, setRequesting] = useState(false);
  const requestInFlight = useRef(false);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [togglingContinue, setTogglingContinue] = useState(false);
  const detailsId = useId();
  const tasks = activityTasks(data);
  const count = tasks.length;
  const agents = tasks.filter((task) => taskKind(task) === "Agent").length;
  const commands = tasks.filter((task) => taskKind(task) === "Command").length;
  const workflows = tasks.filter(
    (task) => taskKind(task) === "Workflow",
  ).length;
  const action = currentAction(data);
  const primary = tasks[0];
  const todos = data.pendingTodos?.items ?? [];
  const completed = todos.filter((todo) => todo.status === "completed").length;
  const goal = data.goal;
  const context = data.contextWindowUsage;
  // Background tasks can outlive a turn (and their terminal event may be
  // missing). They are not evidence that the foreground agent is still busy.
  const backgroundActive = tasks.some(
    (task) => task.taskStatus === "running" || task.taskStatus === "pending",
  );
  const hasActivity = running || backgroundActive;
  // A report the agent has replied past, an old one, or none at all: ask for a
  // fresh one prominently instead of presenting stale text as current.
  const reportAge = monitor?.report ? now - monitor.report.capturedAt : null;
  const age = statusAge(monitor, now);
  const outdatedReason =
    age === "missing"
      ? "No status report yet"
      : age === "replied-since"
        ? "The agent replied after this report"
        : age === "old" && reportAge !== null
          ? `Last report ${elapsed(reportAge)} ago`
          : null;
  const canRequest = !running && !!onRequestStatus;
  const outdated = canRequest && outdatedReason !== null;
  const requestStatus = async () => {
    if (!onRequestStatus || requestInFlight.current) return;
    requestInFlight.current = true;
    setRequesting(true);
    setStatusError(null);
    try {
      await onRequestStatus();
    } catch (cause) {
      const reason = cause instanceof Error && cause.message ? cause.message.slice(0, 160) : "";
      const message = `Could not request status${reason ? `: ${reason}` : ""}. Try again.`;
      setStatusError(message);
      if (statusOpen === false) toast.error(message);
    } finally {
      requestInFlight.current = false;
      setRequesting(false);
    }
  };
  const steps = tasks.flatMap((task) => task.workflow?.agents ?? []);
  const finishedSteps = steps.filter(
    (step) => step.state === "done" || step.state === "skipped",
  ).length;
  const title = running
    ? phase === "stopping"
      ? "Stopping agent…"
      : phase === "waiting"
        ? "Waiting for your input"
        : action.title
    : (idleLabel ??
      (goal?.status === "complete"
        ? "Goal complete"
        : goal?.status === "paused"
          ? "Goal paused"
          : goal?.status === "budgetLimited"
            ? "Goal budget reached"
            : goal
              ? "Ready to continue"
              : "Agent idle"));
  const report = monitor?.report;
  const blocker = report?.blocked.trim();
  const next = report?.next.trim();
  const savedHeadline = ([
    ["Blocked", blocker && !/^(?:none|nothing|no|no blockers?|not blocked|n\/?a|-)[.!]?$/i.test(blocker) ? blocker : undefined],
    ["Doing now", report?.doingNow],
    ["Next", next && !/^(?:nothing (?:pending|left|else|to do)|no (?:next|further) steps?|all done)[.!]?$/i.test(next) ? next : undefined],
    ["Done", report?.done],
    ["Goal", goal?.objective || report?.goal],
    ["Last reply", monitor?.latest],
  ] as const).find(([, text]) => !!text);
  const [label, preview]: readonly [string, string?] = !connected ? ["Reconnecting"]
    : running ? (phase === "working" ? ["Working", primary?.description || action.title] : [title])
      : savedHeadline ?? (backgroundActive ? ["Idle", "Background work reported"] : [monitor === undefined ? "Status" : "No report"]);
  const reportHours = Math.floor((reportAge ?? 0) / 3_600_000);
  const badge = connected && !running && report && age
    ? reportHours >= 24 ? `${Math.floor(reportHours / 24)}d old` : reportHours >= 6 ? `${reportHours}h old` : "Stale"
    : undefined;
  const compactTitle = `Status · ${label}${preview ? `: ${preview}` : ""}${badge ? ` · ${badge}` : ""}`;
  const updateButton = connected && outdated && monitor !== undefined ? (
    <button
      type="button"
      className="jf-thread-control-side-action"
      disabled={requesting}
      aria-label={requesting ? "Requesting status" : "Update status"}
      aria-busy={requesting}
      title={`Update status · ${outdatedReason}`}
      onClick={requestStatus}
    >
      <Icon name="RotateCcw" className={requesting ? "size-3.5 motion-safe:animate-spin" : "size-3.5"} />
      <span className="jf-thread-control-side-action-label">Update</span>
    </button>
  ) : undefined;
  const content = (
    <section
      ref={cardRef}
      className="jf-live-card"
      aria-label="Agent activity"
      data-jb-flow-live-activity={hasLiveData ? "" : undefined}
      data-jb-flow-goal={hasLiveData && !!goal && !!onClearGoal}
      data-jb-flow-branch-pr={!!branchPrUrl}
      data-jb-flow-plan={hasLiveData && todos.length > 0}
      data-collapsed={collapsed}
      data-expanded={expanded}
      data-connected={connected}
      data-active={phase === "working" && running}
      // Catch up hides quiet standalone monitors. The compact row already controls
      // visibility, so never hide its body when someone explicitly opens Status.
      data-quiet={!compact && !hasActivity && connected && !goal && !idleLabel && count === 0 && todos.length === 0 && watches.length === 0 ? "" : undefined}
    >
      <div className="jf-live-heading">
        <span className="jf-live-orbit" aria-hidden="true">
          <Icon name="Zap" className="size-4" />
        </span>
        <div className="jf-live-heading-copy">
          <strong className="jf-live-now" title={title}>
            {title}
          </strong>
        </div>
        {/* A background task has its own lifecycle. Only a foreground turn is Live. */}
        {(hasActivity || !connected || collapsed) && (
          <span className="jf-live-live" data-background={!running && backgroundActive && connected}>
            <span aria-hidden="true" />
            {connected ? (running ? "Live" : backgroundActive ? "Background" : "Idle") : "Reconnecting"}
          </span>
        )}
        {hasActivity && startedAt !== null && (
          <time className="jf-live-elapsed" aria-label="Elapsed time" title={!running ? "Reported background task age" : undefined}>
            {elapsed(now - startedAt)}
          </time>
        )}
        {/* Out of date: the banner in the body carries the Update action, so the header only
            shows it while the body is collapsed. Current: a small refresh icon. */}
        {canRequest && outdated && collapsed && (
          <button
            type="button"
            className="jf-monitor-update"
            disabled={requesting}
            onClick={requestStatus}
            title={outdatedReason ?? "Ask the agent for a fresh status report"}
          >
            {requesting ? "Requesting…" : "Update status"}
          </button>
        )}
        {canRequest && !outdated && (
          <button
            type="button"
            className="jf-monitor-refresh"
            disabled={requesting}
            data-requesting={requesting}
            onClick={requestStatus}
            aria-label="Refresh status"
            title="Ask the agent for a fresh status report"
          >
            <Icon name="RotateCcw" className="size-3.5" />
          </button>
        )}
        {!compact && (
          <button
            type="button"
            className="jf-live-toggle jf-monitor-collapse"
            aria-label={collapsed ? "Expand monitor" : "Collapse monitor"}
            title={collapsed ? "Expand monitor" : "Collapse monitor"}
            aria-expanded={!collapsed}
            aria-controls={bodyId}
            onClick={toggleCollapsed}
          >
            <Icon
              name={collapsed ? "ChevronDown" : "ChevronUp"}
              className="size-4"
            />
          </button>
        )}
      </div>
      <div id={bodyId} hidden={collapsed} className="jf-monitor-body">
        {!running && backgroundActive && primary && (
          <p className="jf-live-summary jf-live-background-summary" title={primary.description}>
            Background work reported: <span>{primary.description}</span>
          </p>
        )}
        {goal && !((!running || expanded) && monitor?.report) && (
          <div className="jf-live-goal">
            <Icon name="Target" className="size-3.5" />
            <p title={goal.objective}>{goal.objective}</p>
          </div>
        )}
        {(!running || expanded) && (
          <div className="jf-monitor-report" data-outdated={outdated}>
            {outdated && (
              <div className="jf-monitor-outdated" role="status">
                <Icon name="Info" className="size-4" />
                <div className="jf-monitor-outdated-copy">
                  <strong>Status is out of date</strong>
                  <span>{outdatedReason}</span>
                </div>
                <button
                  type="button"
                  className="jf-monitor-update jf-monitor-update-hero"
                  disabled={requesting}
                  onClick={requestStatus}
                  title="Ask the agent for a fresh status report"
                >
                  <Icon name="RotateCcw" className={requesting ? "size-3.5 motion-safe:animate-spin" : "size-3.5"} />
                  {requesting ? "Requesting…" : "Update status"}
                </button>
              </div>
            )}
            {monitor?.report ? (
              <>
                <div className="jf-monitor-caption">
                  <span>
                    Status report
                    {canRequest && !outdated && (
                      <span className="jf-monitor-current">
                        {" · "}
                        <Icon name="Check" className="size-3" />
                        up to date
                      </span>
                    )}
                  </span>{" "}
                  <time
                    title={new Date(monitor.report.capturedAt).toLocaleString()}
                  >
                    {elapsed(now - monitor.report.capturedAt)} ago
                  </time>
                </div>
                <dl className="jf-monitor-steps">
                  {(
                    [
                      ["Done", monitor.report.done],
                      ["Next", monitor.report.doingNow ? `Doing now: ${monitor.report.doingNow}` : monitor.report.next],
                      ["Blocked", monitor.report.blocked],
                      ["Goal", goal?.objective || monitor.report.goal],
                    ] as const
                  )
                    .filter(([, text]) => text)
                    .map(([label, text]) => (
                      <div
                        key={label}
                        className="jf-monitor-step"
                        data-field={label}
                      >
                        <dt>{label}</dt>
                        <dd>{text}</dd>
                      </div>
                    ))}
                </dl>
                {expanded && monitor.report.milestones.length > 0 && (
                  <div className="jf-monitor-milestones">
                    {monitor.report.milestones.map((milestone, index) => (
                      <Meter
                        key={`${index}:${milestone.label}`}
                        label={milestone.label}
                        value={milestone.percent}
                        max={100}
                        text={`${Math.round(milestone.percent)}%`}
                      />
                    ))}
                  </div>
                )}
              </>
            ) : monitor?.latest ? (
              <>
                <div className="jf-monitor-caption">
                  <span>Latest reply</span>{" "}
                  <time title={new Date(monitor.latestAt).toLocaleString()}>
                    {elapsed(now - monitor.latestAt)} ago
                  </time>
                </div>
                <p className="jf-monitor-latest">{monitor.latest}</p>
              </>
            ) : (
              !outdated && (
                <p className="jf-monitor-empty">
                  Ready when you are. Request a status report for Goal, Done,
                  Next, Blocked and milestone progress.
                </p>
              )
            )}
            {monitorStale && (
              <p className="jf-monitor-caption" role="status">
                {monitor
                  ? "Status refresh unavailable · showing saved information"
                  : "Status unavailable · try again when connected"}
              </p>
            )}
          </div>
        )}
        {!hasLiveData && (
          <p className="jf-monitor-caption">Live activity unavailable</p>
        )}
        {running && action.detail && (
          <div className="jf-live-action" title={action.detail}>
            {action.detail}
          </div>
        )}
        {!running && primary?.summary && (
          <p className="jf-live-summary">{primary.summary}</p>
        )}
        <div className="jf-live-meters">
          {running &&
            phase === "working" &&
            todos.length === 0 &&
            steps.length === 0 &&
            !(goal?.tokenBudget && goal.tokenBudget > 0) &&
            !(context && context.modelContextWindow > 0) && (
              <div className="jf-live-meter">
                <div>
                  <span>Live activity</span>
                  <strong>In progress</strong>
                </div>
                <div
                  className="jf-live-indeterminate"
                  role="progressbar"
                  aria-label="Live activity in progress"
                >
                  <span />
                </div>
              </div>
            )}
          {todos.length > 0 && (
            <Meter
              label="Plan complete"
              value={completed}
              max={todos.length}
              text={`${completed}/${todos.length}`}
            />
          )}
          {steps.length > 0 && (
            <Meter
              label="Workflow steps finished"
              kind="workflow"
              value={finishedSteps}
              max={steps.length}
              text={`${finishedSteps}/${steps.length}`}
            />
          )}
          {goal?.tokenBudget != null && (
            <Meter
              label="Goal token budget used"
              kind="budget"
              value={goal.tokensUsed}
              max={goal.tokenBudget}
              text={`${Math.round((goal.tokensUsed / goal.tokenBudget) * 100)}%`}
            />
          )}
          {context && (hasActivity || expanded) && (
            <Meter
              kind="context"
              label={
                context.estimated ? "Context used · estimated" : "Context used"
              }
              value={context.usedTokens}
              max={context.modelContextWindow}
              text={`${Math.round((context.usedTokens / context.modelContextWindow) * 100)}%`}
            />
          )}
        </div>
        <div className="jf-live-footer">
          <div className="jf-live-badges">
            {agents > 0 && (
              <span>
                {agents} background agent{agents === 1 ? "" : "s"}
              </span>
            )}
            {commands > 0 && (
              <span>
                {commands} command{commands === 1 ? "" : "s"}
              </span>
            )}
            {workflows > 0 && (
              <span>
                {workflows} workflow{workflows === 1 ? "" : "s"}
              </span>
            )}
            {!running && primary?.model && <span>{primary.model}</span>}
            {goal && (
              <span className="jf-live-goal-usage">
                {goal.tokensUsed.toLocaleString()} tokens ·{" "}
                {elapsed(goal.timeUsedSeconds * 1000)} goal runtime
              </span>
            )}
            {prs.slice(0, expanded ? prs.length : 2).map((pr) => (
              <PrLink key={pr.url} pr={pr} />
            ))}
            {!expanded && prs.length > 2 && (
              <button
                type="button"
                className="jf-live-pr-more"
                onClick={() => setExpanded(true)}
              >
                +{prs.length - 2} PRs
              </button>
            )}
            {!hasActivity && !expanded && (() => {
              // Quiet one-line summary; the bars are in Details.
              const milestones = monitor?.report?.milestones ?? [];
              const parts = [
                milestones.length ? `${milestones.filter((m) => m.percent >= 100).length}/${milestones.length} milestones done` : null,
                context && context.modelContextWindow > 0 ? `context ${Math.round((context.usedTokens / context.modelContextWindow) * 100)}%` : null,
              ].filter(Boolean);
              return parts.length ? <span className="jf-monitor-summary">{parts.join(" · ")}</span> : null;
            })()}
            <button
              type="button"
              className="jf-live-toggle jf-live-details-toggle"
              aria-expanded={expanded}
              aria-controls={detailsId}
              onClick={() => setExpanded(!expanded)}
            >
              {expanded ? "Less" : "Details"}
              <Icon
                name={expanded ? "ChevronUp" : "ChevronDown"}
                className="size-3"
              />
            </button>
          </div>
            {onToggleAutoContinue && autoContinue && (
              <AutoPromptMenu
                autoContinue={autoContinue}
                onToggleAutoContinue={onToggleAutoContinue}
                watches={watches}
                onCancelWatch={onCancelWatch}
              />
            )}
          {statusError && <span role="alert" className="jf-monitor-error">{statusError}</span>}
          {hasActivity && hasLiveData && (!connected || now - updatedAt > 10000) && (
            <span className="jf-live-freshness">
              {connected
                ? `Updated ${elapsed(now - updatedAt)} ago`
                : "Showing last received activity"}
            </span>
          )}
        </div>
        <div id={detailsId} hidden={!expanded} className="jf-live-details">
          {monitor?.report && monitor.latestAt > monitor.report.capturedAt && (
            <div className="jf-live-summary">
              <span className="jf-live-eyebrow">LATEST REPLY</span>
              <p>{monitor.latest}</p>
            </div>
          )}

          {running && action.detail && (
            <div className="jf-live-current-details">
              <span className="jf-live-eyebrow">CURRENT ACTION</span>
              <pre>{action.detail}</pre>
            </div>
          )}
          {goal && (
            <div className="jf-live-goal-details">
              <div>
                <span className="jf-live-eyebrow">
                  GOAL ·{" "}
                  {goal.status === "budgetLimited"
                    ? "budget limited"
                    : goal.status}
                </span>
                {onClearGoal && (
                  <button
                    type="button"
                    className="jf-live-toggle"
                    disabled={clearing}
                    onClick={async () => {
                      setClearing(true);
                      setGoalError(null);
                      try {
                        await onClearGoal();
                      } catch (error) {
                        setGoalError(
                          error instanceof Error
                            ? error.message
                            : String(error),
                        );
                      } finally {
                        setClearing(false);
                      }
                    }}
                  >
                    {clearing ? "Clearing…" : "Clear goal"}
                  </button>
                )}
              </div>
              <p>{goal.objective}</p>
              {goalError && (
                <p className="jf-live-task-error" role="alert">
                  {goalError}
                </p>
              )}
            </div>
          )}
          {count > 0 ? (
            tasks.map((task) => <Task key={task.id} task={task} now={now} />)
          ) : (
            <p className="jf-live-empty">
              {running
                ? "The primary agent is active. Background tasks will appear here when started."
                : "No background tasks running."}
            </p>
          )}
          {todos.length > 0 && (
            <div className="jf-live-plan">
              <span className="jf-live-eyebrow">CURRENT PLAN</span>
              <ol>
                {todos.map((todo) => (
                  <li key={todo.id} data-state={todo.status}>
                    <Icon
                      name={
                        todo.status === "completed"
                          ? "Check"
                          : todo.status === "in_progress"
                            ? "Loader"
                            : "Circle"
                      }
                      className="size-3.5"
                    />
                    {todo.text}
                  </li>
                ))}
              </ol>
            </div>
          )}
        </div>
        <div className="jf-live-signal" aria-hidden="true">
          <span />
        </div>
      </div>
    </section>
  );
  return (
    <ThreadControl
      name="status"
      label={label}
      preview={preview}
      badge={badge}
      title={compactTitle}
      tone={label === "Blocked" ? tone("needs") : undefined}
      icon="Activity"
      sideAction={updateButton}
      // An idle thread without a goal or a plan: the control only repeats its last report.
      resting={connected && !hasActivity && !goal && todos.length === 0}
    >
      {content}
    </ThreadControl>
  );
}

type Wakeups = {
  autoContinue: { enabled: boolean; scheduledAt: number | null };
  watches: { kind: "ci" | "release"; key: string; label: string }[];
};

/** What will wake this thread (auto-continue, CI/review watches, release waits), kept in step with the server. */
function useWakeups(threadId: string, enabled: boolean) {
  const rpc = useRpc<typeof rpcContract>();
  const [state, setState] = useState<Wakeups | null>(null);
  const load = useCallback(() => {
    if (!enabled || !threadId) return;
    rpc.call("wakeups_get", { threadId }).then(setState, () => setState(null));
  }, [rpc, threadId, enabled]);
  useEffect(() => {
    setState(null);
    load();
  }, [load]);
  useRealtime("jb-flow-changed", load);
  const toggle = useCallback(
    async (next: boolean) => {
      const autoContinue = await rpc.call("auto_continue_set", { threadId, enabled: next });
      setState((current) => (current ? { ...current, autoContinue } : current));
    },
    [rpc, threadId],
  );
  const cancel = useCallback(
    async (watch: { kind: "ci" | "release"; key: string }) => {
      await rpc.call("wakeup_cancel", { threadId, ...watch });
      setState((current) => (current ? { ...current, watches: current.watches.filter((w) => w.key !== watch.key) } : current));
    },
    [rpc, threadId],
  );
  return { state, toggle, cancel };
}

export function LiveActivityBanner({
  runningSince,
  trackedPrs = {},
  watches = {},
}: {
  runningSince: Record<string, { since: number }>;
  trackedPrs?: Record<string, readonly ActivityPr[]>;
  watches?: Record<string, { label: string }>;
}) {
  const sdk = useSdk();
  const rpc = useRpc<typeof rpcContract>();
  const composer = useComposer();
  const { values } = useSettings();
  const { threads } = useSidebarThreads();
  const scope = composer.scope;
  const threadId = scope.kind === "thread" ? scope.threadId : null;
  const thread = threads.find((thread) => thread.id === threadId);
  const pullRequest = useBranchPr(thread?.environment?.id);
  const running =
    composer.isRunning ||
    thread?.status === "active" ||
    thread?.status === "starting" ||
    thread?.status === "stopping";
  // A conductor's conversation has its own page and status; the monitor stays out of it.
  const conductors = useConductorThreadIds();
  const enabled =
    !!threadId && values?.threadMonitor === true && !thread?.isArchived && !conductors.has(threadId);
  const wakeups = useWakeups(threadId ?? "", enabled);
  const { data, updatedAt } = useActivity(threadId ?? "", enabled);
  const monitor = useThreadStatus(threadId ?? "", enabled, running);
  const connection = useRealtimeConnectionState();
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!enabled) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [enabled]);
  if (!enabled || !threadId) return null;
  const activity = data ?? {
    activeBackgroundCommands: [],
    activeWorkflows: [],
    rows: [],
    pendingTodos: null,
    goal: null,
  };
  const tasks = activityTasks(activity);
  const taskStart =
    tasks.length > 0 ? Math.min(...tasks.map((task) => task.startedAt)) : null;
  const prs = mergeBranchPrs<ActivityPr>(trackedPrs[threadId] ?? [], pullRequest, true);
  return (
    <ActivityCard
      key={threadId}
      data={activity}
      hasLiveData={!!data}
      idleLabel={
        thread?.status === "error"
          ? "Agent needs attention"
          : thread?.hasPendingInteraction
            ? "Waiting for your input"
            : watches[threadId]
              ? `Waiting · ${watches[threadId].label}`
              : undefined
      }
      monitor={monitor?.snapshot}
      monitorStale={monitor?.stale}
      autoContinue={wakeups.state?.autoContinue ?? null}
      onToggleAutoContinue={wakeups.toggle}
      watches={wakeups.state?.watches ?? []}
      onCancelWatch={wakeups.cancel}
      onRequestStatus={async () => {
        await rpc.call("thread_reply", { threadId, text: statusPrompt(values?.statusPrompt, values?.nowQueue === true) });
      }}
      running={running}
      startedAt={running ? runningSince[threadId]?.since ?? taskStart : taskStart}
      now={now}
      updatedAt={updatedAt}
      connected={connection === "connected"}
      prs={prs}
      branchPrUrl={pullRequest?.url}
      onClearGoal={
        thread && !thread.isArchived
          ? async () => {
              await sdk.threads.clearGoal({ threadId });
            }
          : undefined
      }
      phase={
        thread?.status === "stopping"
          ? "stopping"
          : thread?.hasPendingInteraction
            ? "waiting"
            : "working"
      }
    />
  );
}
