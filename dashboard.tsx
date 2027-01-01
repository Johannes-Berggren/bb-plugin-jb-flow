import { useEffect, useMemo, useRef, useState } from "react";
import {
  experimental_useSidebarThreads as useSidebarThreads, useBbNavigate, useSettings,
  type PluginSidebarProject, type PluginSidebarThread as Thread,
} from "@get-bb/plugin-sdk/app";
import { Glyph, type GlyphName } from "@/components/ui/glyph";
import { Icon } from "@/components/ui/icon";
import { INTERVAL_MS, INTERVALS } from "./activity";
import { attentionNeeded, type Assessment, type ThreadKind } from "./assessment";
import { useTriageBranchPr } from "./branch-pr";
import { CATCH_UP_EVENT } from "./catch-up-model";
import { useFlowState } from "./flow-state";
import { waited } from "./now-model";
import type { FlowState } from "./rpc-contract";
import { triageForest, triageQueue, triageSets, type TriageForest, type TriageSetsInput } from "./triage-model";
import { useNow } from "./ui-extras";
import { useSelectedWorkspace, useWorkspaces } from "./workspace-client";
import { inWorkspace } from "./workspaces";
import "./dashboard.css";

type Run = FlowState["running"][string];
type Row = Assessment & { id: string; title: string; project: string; run?: Run; watch?: string };
type Frame = { rows: Row[]; now: number; syncedAt: number | null };
const primary = ["reply", "stuck", "running", "waiting", "done"] as const;
const secondary = ["ready", "open"] as const;
const categories: Record<ThreadKind, { name: string; icon: GlyphName }> = {
  reply: { name: "Needs you", icon: "question" },
  stuck: { name: "Stuck", icon: "alert" },
  running: { name: "Running", icon: "terminal" },
  waiting: { name: "Waiting", icon: "hourglass" },
  done: { name: "Done", icon: "check" },
  ready: { name: "Ready to go", icon: "rocket" },
  open: { name: "Open", icon: "dot" },
};

function clock(at: number) {
  return new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}
function age(ms: number) {
  return ms < 60_000 ? `${Math.max(0, Math.floor(ms / 1000))}s` : waited(ms);
}

// The sidebar groups families into rows. The dashboard counts individual agents
// so that even a folded child can be opened in one click.
function dashboardRows(forest: TriageForest, projects: readonly PluginSidebarProject[], state: FlowState,
  branchPr: TriageSetsInput["branchPr"], now: number): Row[] {
  const names = new Map(projects.map((p) => [p.id, p.name]));
  const sets = triageSets({ forest, state, activeThreadId: null, branchPr, now });
  const queue = triageQueue(forest, state, { nowEnabled: true, activeThreadId: null, now });
  const snoozed = (t: Thread) => !!state.snoozes[t.id] ||
    (state.snoozedSectionId !== null && t.sectionId === state.snoozedSectionId);
  const rows: Row[] = [];
  for (const root of forest.liveRows) {
    for (const t of forest.trees.get(root.id) ?? [root]) {
      if ((snoozed(root) || snoozed(t)) && !queue?.entries.has(t.id)) continue;
      let status = sets.assess(t);
      if (status.kind === "done" && !sets.doneRow(root)) {
        status = { ...status, kind: "open", reason: "Filed or has unfinished work in this thread tree" };
      }
      rows.push({ ...status, id: t.id, title: t.displayTitle, project: names.get(t.projectId) ?? "Unknown project",
        run: state.running[t.id], watch: state.watching[t.id]?.label });
    }
  }
  return rows;
}

/** A rolling window with the newest bucket on the right. Empty time is blank. */
export function eventStrip(run: Run | undefined, now: number) {
  const counts = Array<number>(INTERVALS).fill(0);
  const end = Math.floor(now / INTERVAL_MS) * INTERVAL_MS;
  for (const { at, count } of run?.samples ?? []) {
    const i = INTERVALS - 1 - (end - at) / INTERVAL_MS;
    if (i >= 0 && i < counts.length) counts[i] = count;
  }
  return counts;
}

function Strip({ row, now }: { row: Row; now: number }) {
  const counts = eventStrip(row.run, now);
  const n = counts.reduce((a, b) => a + b, 0);
  const label = `${n} event batches observed in the last 3 minutes`;
  return (
    <span className="jf-dash-strip" role="img" aria-label={label} title={label}>
      {counts.map((count, i) => <i key={i} data-lit={count > 0} style={{ height: count ? Math.min(100, 22 + 19 * Math.log2(1 + count)) + "%" : 2 }} />)}
    </span>
  );
}

function ThreadLine({ row, now, open }: { row: Row; now: number; open: (id: string) => void }) {
  const { kind, quiet, run } = row;
  const { icon, name } = categories[kind];
  const last = kind === "running" && run?.samples?.length ? ` · last event ${age(now - run.lastEventAt)} ago` : "";
  const reason = quiet ? `Quiet · last activity ${age(now - row.since)} ago` : row.reason + last;
  const started = kind === "running" && run ? run.since : row.since;
  return (
    <button type="button" className="jf-dash-row" data-kind={kind} data-quiet={quiet}
      title={`${row.title} · ${reason} · Open in split view`} onClick={() => open(row.id)}>
      <Glyph name={quiet ? "alert" : icon} />
      <span className="jf-dash-subject">
        <strong>{row.title}</strong>
        <span><span className="jf-dash-project">{row.project}</span> · <span className="jf-dash-reason">{reason}</span></span>
      </span>
      {kind === "running" && <Strip row={row} now={now} />}
      <span className="jf-dash-age" title={`${name} · ${new Date(started).toLocaleString()}`}>{age(now - started)}</span>
      <Icon name="ArrowUpRight" className="size-4" />
    </button>
  );
}

const oldestFirst = (a: Row, b: Row) => a.since - b.since || a.id.localeCompare(b.id);
const latestFirst = (a: Row, b: Row) => -oldestFirst(a, b);

// Watches have no creation timestamp. Only assign a time to changes observed
// while connected, and clear the baseline on scope changes or reconnects.
function useWatchChanges(frame: Frame, live: boolean) {
  const previous = useRef<Map<string, string | undefined> | null>(null);
  const [changes, setChanges] = useState<Row[]>([]);
  useEffect(() => {
    if (!live) { previous.current = null; return; }
    const before = previous.current;
    previous.current = new Map(frame.rows.map((r) => [r.id, r.watch]));
    if (!before) return;
    const changed = frame.rows.filter((r) => before.has(r.id) && before.get(r.id) !== r.watch)
      .map((r) => ({ ...r, kind: "waiting" as const, since: frame.now, reason: r.watch || "Watch ended" }));
    if (changed.length) setChanges((old) => [...changed, ...old].slice(0, 8));
  }, [frame, live]);
  return changes;
}

function Board({ current, problem, retry, open, catchUp }: {
  current: Frame; problem: string | null; retry: () => void; open: (id: string) => void;
  /** Opens the Catch up deck on what this board shows; null when the deck is off or would show another workspace. */
  catchUp: (() => void) | null;
}) {
  const [paused, pause] = useState<Frame | null>(null);
  const [wide, setWide] = useState(false);
  const [filter, setFilter] = useState<ThreadKind | null>(null);
  const frame = paused ?? current;
  const { rows, syncedAt, now } = frame;
  const changes = useWatchChanges(frame, !problem && !paused && syncedAt !== null);
  const alerts = rows.filter(attentionNeeded).sort(oldestFirst);
  const quiet = rows.filter((r) => r.quiet);
  const uncertain = rows.some((r) => r.kind === "open");
  const waiting = rows.filter((r) => r.kind === "waiting").sort(oldestFirst);
  const other = rows.filter((r) => r.kind === "ready" || r.kind === "open").sort(latestFirst);
  const running = rows.filter((r) => r.kind === "running").sort((a, b) =>
    (a.run?.since ?? a.since) - (b.run?.since ?? b.since) || a.id.localeCompare(b.id));
  const ids = new Set(rows.map((r) => r.id));
  const recent = [...rows.filter((r) => r.kind === "done"), ...changes.filter((r) => ids.has(r.id))]
    .sort(latestFirst).slice(0, 6);
  const headline = problem ?? (paused ? "Paused" : !syncedAt ? "Connecting…" : !rows.length ? "No visible threads"
    : alerts.length ? `${alerts.length} ${alerts.length === 1 ? "thread needs" : "threads need"} attention`
    : quiet.length ? "Check quiet runs" : uncertain ? "Open threads to review" : "All clear");
  const stat = (kind: ThreadKind) => {
    const { name, icon } = categories[kind];
    const count = rows.filter((row) => row.kind === kind).length;
    return (
      <button type="button" key={kind} data-kind={kind} aria-pressed={filter === kind}
        aria-label={`${name}, ${count}`} onClick={() => setFilter(filter === kind ? null : kind)}>
        <span><Glyph name={icon} />{name}</span><strong>{count}</strong>
      </button>
    );
  };
  const list = (title: string, items: Row[], bars = false, deck = false) => (
    <section key={title}>
      <div className="jf-dash-section">
        <h2>{title}</h2><span>{items.length}</span>
        {bars && <span className="jf-dash-legend">Events · 3 min</span>}
        {deck && catchUp && items.length > 0 && <button type="button" onClick={catchUp} title="Go through these one card at a time">Catch up</button>}
        {filter && <button type="button" onClick={() => setFilter(null)}>Show all</button>}
      </div>
      {items.map((row, index) => <ThreadLine key={title === "Recent activity" ? index : row.id} row={row} now={now} open={open} />)}
      {!items.length && <p>No threads in this group.</p>}
    </section>
  );
  return (
    <div className="jf-dash-board" data-wide={wide}>
      <div className="jf-dash-tools">
        <span data-live={!problem && !paused && !!syncedAt}>
          {problem ? "Stale" : paused ? "Paused" : syncedAt ? "Live" : "Syncing"}
        </span>
        <span>{syncedAt && `Synced ${clock(syncedAt)}`}</span>
        {problem && <button type="button" onClick={retry}>Retry</button>}
        <button type="button" aria-pressed={!!paused} disabled={!syncedAt} onClick={() => pause(paused ? null : current)}>
          <Icon name={paused ? "Play" : "Pause"} />{paused ? "Resume" : "Pause"}
        </button>
        <button type="button" aria-pressed={wide} onClick={() => setWide(!wide)}><Icon name="Columns2" />Wide</button>
      </div>
      <h1 role="status">{headline === "All clear" && <Glyph name="check" />}{headline}</h1>
      {rows.length > 0 ? <>
        <p>{rows.length} {rows.length === 1 ? "thread" : "threads"}
          {alerts[0] && ` · Longest wait ${age(now - alerts[0].since)}`}
          {!!quiet.length && ` · ${quiet.length} quiet`}
          {" · Open a thread in split view"}
        </p>
        <div className="jf-dash-stats">{primary.map(stat)}</div>
        <div className="jf-dash-other">{secondary.map(stat)}</div>
        {filter ? list(categories[filter].name, filter === "running" ? running :
          rows.filter((r) => r.kind === filter).sort(filter === "done" || filter === "open" ? latestFirst : oldestFirst), filter === "running", filter === "reply")
          : <>
            {!!alerts.length && list("Needs attention", alerts, false, true)}
            {!!running.length && list("Running", running, true)}
            {!!waiting.length && list("Waiting", waiting)}
            {!alerts.length && !!recent.length && list("Recent activity", recent)}
            {!alerts.length && !!other.length && list("Recently updated", other.slice(0, 5))}
          </>}
      </> : syncedAt && !problem && <p>There are no visible, awake threads in this workspace.</p>}
    </div>
  );
}

export function Dashboard() {
  const { threads, projects, status } = useSidebarThreads();
  const { state, stale, connection, syncedAt, refetch } = useFlowState();
  const workspaces = useWorkspaces();
  const selected = useSelectedWorkspace();
  const [override, setOverride] = useState<string | null | undefined>();
  const chosen = override === undefined ? selected : override;
  const scope = chosen && chosen !== "unassigned" && workspaces.ready &&
    !workspaces.state.workspaces.some((w) => w.id === chosen) ? null : chosen;
  const navigate = useBbNavigate();
  // The deck goes through the selected workspace, so the board offers it only while it shows that one.
  const deckOn = useSettings().values?.catchUp === true && scope === selected;
  const now = useNow(INTERVAL_MS);
  const forest = useMemo(() => triageForest(threads.filter((t) =>
    inWorkspace(t, scope, workspaces.state, threads)), false, threads), [threads, scope, workspaces.state]);
  const branchPr = useTriageBranchPr(forest.liveThreads, state);
  const frame = useMemo(() => ({
    rows: state ? dashboardRows(forest, projects, state, branchPr, now) : [], now, syncedAt,
  }), [forest, projects, state, branchPr, now, syncedAt]);
  const problem = connection !== "connected" ? "Connection interrupted"
    : stale || status === "error" || (scope && workspaces.error) ? "Couldn’t refresh status"
    : status !== "ready" || (scope && !workspaces.ready) ? "Loading threads…" : null;
  return (
    <div className="jf-dashboard">
      <div className="jf-dash-scope">
        <select aria-label="Dashboard workspace" value={scope ?? ""} onChange={(e) => setOverride(e.target.value || null)}>
          <option value="">All workspaces</option>
          {workspaces.state.workspaces.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
          <option value="unassigned">No workspace</option>
        </select>
      </div>
      <Board key={scope ?? ""} current={frame} problem={problem}
        retry={() => { refetch(); void workspaces.refresh(); }} open={(id) => navigate.toThread(id, { split: true })}
        catchUp={deckOn ? () => window.dispatchEvent(new CustomEvent(CATCH_UP_EVENT)) : null} />
    </div>
  );
}
