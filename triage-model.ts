// The Triage list's model: which threads count as stalled, your move, done and
// so on, the groups the sidebar shows them in, and each row's reason line. Pure
// (no React, no SDK at runtime) so node:test covers it. The sidebar and the
// palette both read it, so they agree on what needs you and why.
import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import type { GlyphName } from "@/components/ui/glyph";
import type { ConductorBrief } from "./rpc-contract";
import type { FlowState } from "./server";
import type { Lane } from "./lanes";
import { headlineOf } from "./conductor-model.ts";
import { assessThread, attentionNeeded, runningTurn, backgroundWork, type Assessment, type ThreadKind } from "./assessment.ts";
import { needsMe, replyQueued, type Blocker } from "./needs-me.ts";
import { BLOCKER_LABEL, DUE_NOW_MS, actionablePr, blockerFor, entryFor, nowQueue, reasonLabel, sidebarNowThread, sidebarPrReason, type NowEntry } from "./now-model.ts";
import { groupByProject, groupBySection, quietFor, sortRows } from "./sidebar-groups.ts";
import { childrenByParent, rootIds, topLevel, treesOf, withMatches, withRows } from "./subthreads.ts";
import { tone } from "./tone.ts";
import { formatDue } from "./when.ts";

/** A promise to report back counts as stalled after this long idle (matches awaiting.ts). */
export const STALLED_AFTER_MS = 60 * 60_000;
/** How many Now rows show before "Show N more". The list only helps while it's short. */
export const NOW_ROWS = 7;
/** Waiting this long on you turns the row's reason amber. */
export const OVERDUE_WAIT_MS = 24 * 3_600_000;

// --- smart filters (computed sets, not your sections) --------------------------------

export type SmartId = "needs" | "stalled" | "yourMove" | "readyToGo" | "running" | "prAction" | "readyToMerge" | "autopilot" | "done";
/** A smart filter, or one machine's threads (`machine:<hostId>`). */
export type TriageFilter = SmartId | `machine:${string}`;
export const SMART: ReadonlyArray<{ id: SmartId; label: string; glyph: GlyphName; tone: string; hint: string }> = [
  { id: "needs", label: "Needs me", glyph: "question", tone: tone("needs"), hint: "Awaiting your input, including questions you’ve read, or a failed turn" },
  { id: "stalled", label: "Stalled", glyph: "hourglass", tone: tone("needs"), hint: "The agent said it would report back, but has been idle for over an hour. Nudge it" },
  { id: "yourMove", label: "Your move", glyph: "question", tone: tone("accent"), hint: "You've read it, but the agent's last message asks you to decide, answer or act" },
  { id: "readyToGo", label: "Ready to go", glyph: "check", tone: "text-muted-foreground", hint: "The agent has next steps lined up and is waiting for your go. Nothing is stuck" },
  { id: "running", label: "Running", glyph: "spinner", tone: tone("running"), hint: "Agents working right now" },
  { id: "prAction", label: "PR action", glyph: "pr", tone: tone("failed"), hint: "An open PR has failing checks, requested changes or conflicts" },
  { id: "readyToMerge", label: "Ready to merge", glyph: "pr", tone: tone("ready"), hint: "An open PR is green and ready" },
  { id: "autopilot", label: "Autopilot", glyph: "hourglass", tone: tone("merged"), hint: "Waiting on CI, a release or a usage-limit reset; you'll be pinged" },
  { id: "done", label: "Done", glyph: "check", tone: tone("ready"), hint: "Confirmed complete with no outstanding work in the thread or its children" },
];

/** "Alex’s Mac Studio" is "Mac Studio": the owner is you. */
export const machineLabel = (name: string) => name.replace(/^[^’']+[’']s\s+/, "");

/** The machine a thread runs on: via its environment, else the server's thread map. */
export function threadHost(thread: PluginSidebarThread, machines: FlowState["machines"] | undefined): string | undefined {
  if (!machines) return undefined;
  return (thread.environment?.id ? machines.environmentHosts[thread.environment.id] : undefined) ?? machines.threadHosts[thread.id];
}

// --- the thread forest ---------------------------------------------------------------

/** The PR for a thread's branch, from bb's GitHub PR Status plugin. */
export type BranchPrState = { url: string; state: string; attention?: string };

/** The live threads as rows, each with its subthreads. */
export type TriageForest = {
  liveThreads: PluginSidebarThread[];
  /** Threads with a row of their own: subthreads ride under their parent's row. */
  liveRows: PluginSidebarThread[];
  subthreads: Map<string, PluginSidebarThread[]>;
  /** Each row with everything under it. Now, the filters and their counts look at subthreads too. */
  trees: Map<string, PluginSidebarThread[]>;
  /** Each thread's row. */
  rootOf: Map<string, string>;
  /** Archiving would include a hidden dependent or work outside this scope. */
  incomplete: Set<string>;
};

export function triageForest(threads: readonly PluginSidebarThread[], createdOrder: boolean, allThreads = threads): TriageForest {
  const liveThreads = threads.filter((thread) => !thread.isHidden && !thread.isArchived);
  const liveRows = topLevel(liveThreads);
  const subthreads = childrenByParent(sortRows(liveThreads, createdOrder));
  const trees = treesOf(liveRows, subthreads);
  const rootOf = rootIds(trees);
  const incomplete = new Set<string>();
  for (const t of allThreads) {
    if (t.isArchived) continue;
    for (const parent of [t.parentThreadId, t.lifecycleOwnerThreadId, t.isHidden && t.sourceThreadId]) {
      const root = parent && rootOf.get(parent);
      if (root && root !== rootOf.get(t.id)) incomplete.add(root);
    }
  }
  return { liveThreads, liveRows, subthreads, trees, rootOf, incomplete };
}

/** Now and Moving, and which row each entry brings in. */
export type TriageQueue = {
  now: NowEntry[];
  moving: NowEntry[];
  /** Every entry in Now or Moving, by thread. */
  entries: Map<string, NowEntry>;
  /** The rows Now and Moving hold: each entry's own row, or the row it sits under. */
  rows: Set<string>;
  /** The first entry, in queue order, that brought each row in: its own or a subthread's. */
  surfacedBy: Map<string, NowEntry>;
};

/**
 * Now and Moving, or null while Now is off. Before the plugin state arrives Now
 * is empty, so the list doesn't show Needs me and then swap it.
 */
export function triageQueue(
  forest: TriageForest,
  state: FlowState | null,
  { nowEnabled, activeThreadId, now, previous = [] }: { nowEnabled: boolean; activeThreadId: string | null; now: number; previous?: readonly string[] },
): TriageQueue | null {
  if (!nowEnabled) return null;
  let queue: { now: NowEntry[]; moving: NowEntry[] } = { now: [], moving: [] };
  if (state) {
    // Subthreads are candidates too; each follows its row's pin and snooze. One
    // that wants you brings its row into Now, and shows under it there.
    const candidates = withRows(
      forest.liveRows.filter((row) => !row.isPinned),
      forest.trees,
    ).map(({ thread, row }) => sidebarNowThread(thread, state.snoozedSectionId !== null && row.sectionId === state.snoozedSectionId));
    queue = nowQueue(candidates, state, { now, openThreadId: activeThreadId, previous });
  }
  const all = [...queue.now, ...queue.moving];
  const entries = new Map(all.map((entry) => [entry.thread.id, entry]));
  const rows = new Set([...entries.keys()].flatMap((id) => forest.rootOf.get(id) ?? []));
  const surfacedBy = new Map<string, NowEntry>();
  for (const entry of all) {
    const rowId = forest.rootOf.get(entry.thread.id);
    if (rowId !== undefined && !surfacedBy.has(rowId)) surfacedBy.set(rowId, entry);
  }
  return { ...queue, entries, rows, surfacedBy };
}

// --- what each thread is --------------------------------------------------------------

export type TriageSetsInput = {
  forest: TriageForest;
  state: FlowState | null;
  activeThreadId: string | null;
  /**
   * The PR for a thread's branch: null when it has none (or nothing can tell),
   * undefined while that's still loading. Leave it out to look at tracked PRs only.
   */
  branchPr?: (thread: PluginSidebarThread) => BranchPrState | null | undefined;
  now: number;
};

export type TriageSets = {
  assess: (thread: PluginSidebarThread) => Assessment;
  /** Each smart filter's test, for one thread (a subthread counts on its own). */
  sets: Record<SmartId, (thread: PluginSidebarThread) => boolean>;
  needs: (thread: PluginSidebarThread) => boolean;
  busy: (thread: PluginSidebarThread) => boolean;
  isStalled: (thread: PluginSidebarThread) => boolean;
  /** A row with nothing left to do, and nothing under it either. */
  doneRow: (row: PluginSidebarThread) => boolean;
};

export function triageSets({ forest, state, activeThreadId, branchPr, now }: TriageSetsInput): TriageSets {
  const { trees, rootOf, liveRows } = forest;
  const treeOf = (row: PluginSidebarThread) => trees.get(row.id) ?? [row];
  const rowById = new Map(liveRows.map((row) => [row.id, row]));
  const needs = (thread: PluginSidebarThread) => needsMe(thread, state?.awaiting, state?.blockers);
  const busy = runningTurn;
  // Promised to report back, but nothing is running and nothing is watching for it.
  const isStalled = (thread: PluginSidebarThread) =>
    !busy(thread) && !backgroundWork(thread) && thread.status === "idle" &&
    !needs(thread) && !replyQueued(thread) &&
    state?.promised[thread.id] !== undefined &&
    state?.watching[thread.id] === undefined &&
    quietFor(thread, now) > STALLED_AFTER_MS;
  // BB can know a branch PR that was never mentioned by the agent.
  // A missing answer must not be interpreted as a branch without a PR.
  const byThread = new Map<string, BranchPrState[] | null>();
  const prStates = (thread: PluginSidebarThread): BranchPrState[] | null => {
    if (byThread.has(thread.id)) return byThread.get(thread.id)!;
    const states: BranchPrState[] = [...(state?.threadPrs[thread.id] ?? [])];
    const branch = branchPr?.(thread);
    if (branch) {
      const index = states.findIndex((pr) => pr.url.toLowerCase() === branch.url.toLowerCase());
      // A stale branch snapshot cannot undo a merge.
      if (index === -1) states.push(branch);
      else if (states[index]!.state !== "merged") states[index] = branch;
    }
    const result = branch === undefined && branchPr ? null : states;
    byThread.set(thread.id, result);
    return result;
  };
  const openPrs = (thread: PluginSidebarThread) =>
    (prStates(thread) ?? []).filter((pr) => pr.state === "open" || pr.state === "draft");
  const decisions = new Map<PluginSidebarThread, Assessment>();
  const assess = (thread: PluginSidebarThread) => {
    const result = decisions.get(thread) ?? assessThread(thread, state, now, prStates(thread));
    decisions.set(thread, result);
    return result;
  };
  const finished = (thread: PluginSidebarThread) =>
    thread.id !== activeThreadId && !thread.isPinned && thread.sectionId === null && assess(thread).kind === "done";
  // Only unfiled rows: anything you put in a section stays there. Archiving a
  // thread archives its subthreads with it (bb does), so a row is done only when
  // everything under it is finished too.
  const doneRows = new Map<string, boolean>();
  const doneRow = (row: PluginSidebarThread) => {
    let done = doneRows.get(row.id);
    if (done === undefined) {
      done = !forest.incomplete.has(row.id) && row.sectionId === null && treeOf(row).every(finished);
      doneRows.set(row.id, done);
    }
    return done;
  };
  const sets: Record<SmartId, (thread: PluginSidebarThread) => boolean> = {
    needs,
    stalled: isStalled,
    yourMove: (thread) => !thread.isUnread && assess(thread).kind === "reply" && state?.awaiting[thread.id] !== undefined,
    readyToGo: (thread) => assess(thread).kind === "ready" && state?.readyToGo?.[thread.id] !== undefined,
    running: (thread) => assess(thread).kind === "running",
    prAction: (thread) =>
      !busy(thread) && openPrs(thread).some((pr) => ["checks_failed", "changes_requested", "conflicts"].includes(pr.attention ?? "")),
    readyToMerge: (thread) => !busy(thread) && openPrs(thread).some((pr) => pr.attention === "ready_to_merge"),
    autopilot: (thread) => state?.watching[thread.id] !== undefined,
    // A subthread goes with its row: it's done when the row is.
    done: (thread) => {
      const row = rowById.get(rootOf.get(thread.id) ?? "");
      return row !== undefined && doneRow(row);
    },
  };
  return { sets, needs, busy, isStalled, doneRow, assess };
}

// --- the groups ---------------------------------------------------------------------

/** A group in the Triage list. The sidebar adds what its header action runs. */
export type TriageGroup = {
  id: string;
  title: string;
  threads: PluginSidebarThread[];
  /** What the header counts when it isn't the rows, e.g. a filter's matches including subthreads. */
  count?: number;
  defaultCollapsed?: boolean;
  limit?: number;
  /** The header's action: Archive all, Nudge all, or Make workspace for a project group. */
  action?: "archive-all" | "nudge-all" | "make-workspace";
  hint?: string;
  dynamic?: { glyph: GlyphName; tone: string };
  /** First of your own sections: draws the "Your sections" divider above it. */
  firstUserGroup?: boolean;
  /** Your section, but the plugin also files matching threads into it. */
  auto?: boolean;
  /** Your section behind this group (null = return to automatic sorting). */
  section?: { id: string | null; name: string; isLane: boolean };
  /** One project in Groups, or part of a workspace’s unfiled lane. */
  project?: { id: string; name: string };
  attention?: number;
};

export type TriageGroupsInput = {
  forest: TriageForest;
  queue: TriageQueue | null;
  sets: TriageSets;
  state: FlowState | null;
  lanes: readonly Lane[];
  otherSections: readonly { id: string; name: string }[];
  /** Lanes and your own sections in one order: a lane's key is `sectionKey(lane.sectionId)`. */
  sectionKeys: readonly string[];
  sectionKey: (sectionId: string | null) => string;
  createdOrder: boolean;
  /** The workspace splits its unfiled threads by project. */
  groupByProject: boolean;
  view?: SidebarView;
  projectName: (projectId: string) => string | undefined;
  smart: TriageFilter | null;
  tagFilter: string | null;
  lastUpdated: boolean;
};

export type TriageGroups = {
  groups: TriageGroup[];
  smartCounts: Record<SmartId, number>;
  machineCounts: Map<string, number>;
  /** With a filter on: the threads that match or lead to a match. */
  shown: Set<string> | null;
};

export function triageGroups(input: TriageGroupsInput): TriageGroups {
  const { forest, queue, sets: triage, state, lanes, otherSections, sectionKeys, sectionKey, createdOrder, smart, tagFilter, lastUpdated } = input;
  const { trees, rootOf, liveRows, liveThreads } = forest;
  const { sets, needs, isStalled, doneRow, assess } = triage;
  const machines = state?.machines;
  const tags = state?.tags ?? {};
  const snoozedSectionId = state?.snoozedSectionId ?? null;
  const tagged = (thread: PluginSidebarThread) => tagFilter === null || (tags[thread.id] ?? []).includes(tagFilter);
  const treeOf = (row: PluginSidebarThread) => trees.get(row.id) ?? [row];
  const rowById = new Map(liveRows.map((row) => [row.id, row]));
  // A tag filter keeps the rows with a tagged thread at or under them.
  const tagShown = tagFilter === null ? null : withMatches(trees, tagged);
  const visible = sortRows(tagShown ? liveRows.filter((row) => tagShown.has(row.id)) : liveRows, createdOrder);
  const visibleIds = new Set(visible.map((row) => row.id));
  // No Snoozed section until the first snooze: then nothing is snoozed (a null
  // sectionId is "unsectioned", not "in a missing section").
  const isSnoozed = (thread: PluginSidebarThread) =>
    snoozedSectionId !== null && thread.sectionId === snoozedSectionId && !queue?.rows.has(thread.id);
  const snoozed = visible.filter(isSnoozed);
  const awake = visible.filter((thread) => !isSnoozed(thread));
  const wakeAt = (threadId: string) => state?.snoozes[threadId]?.until ?? 0;
  const snoozedGroup = (threads: PluginSidebarThread[], wakeTime = (thread: PluginSidebarThread) => wakeAt(thread.id)): TriageGroup => ({
    id: "snoozed",
    title: "Snoozed",
    threads: threads.sort((a, b) => wakeTime(a) - wakeTime(b)),
    defaultCollapsed: true,
    dynamic: { glyph: "alarm", tone: "text-muted-foreground" },
  });
  // What the filter chips count: every awake row and its subthreads, each on its own.
  const counted = awake.flatMap(treeOf).filter((thread) => tagged(thread) && !isSnoozed(thread));
  const smartCounts = Object.fromEntries(SMART.map((entry) => [entry.id, counted.filter(sets[entry.id]).length])) as Record<SmartId, number>;
  const machineCounts = new Map<string, number>();
  for (const thread of counted) {
    const host = threadHost(thread, machines);
    if (host) machineCounts.set(host, (machineCounts.get(host) ?? 0) + 1);
  }

  const machineId = smart?.startsWith("machine:") ? smart.slice("machine:".length) : null;
  const onMachine = (thread: PluginSidebarThread) => threadHost(thread, machines) === machineId;

  if (lastUpdated) {
    // Smart and machine filters use the same candidates as their counts.
    // Tag-only and unfiltered views also include snoozed threads.
    const matches = smart === null ? liveThreads.filter(tagged) : counted.filter(machineId === null ? sets[smart as SmartId] : onMachine);
    const updated: PluginSidebarThread[] = [];
    const sleeping: PluginSidebarThread[] = [];
    const snoozedRootIds = new Set(snoozed.map((thread) => thread.id));
    for (const thread of sortRows(matches, false)) {
      // A snoozed top-level row parks its subthreads, even in the flat view.
      if (isSnoozed(thread) || snoozedRootIds.has(rootOf.get(thread.id) ?? "")) sleeping.push(thread);
      else updated.push(thread);
    }
    return {
      smartCounts,
      machineCounts,
      shown: null,
      groups: [
        ...(updated.length > 0 || sleeping.length === 0 ? [{ id: "last-updated", title: "Last updated", threads: updated }] : []),
        snoozedGroup(sleeping, (thread) => wakeAt(isSnoozed(thread) ? thread.id : (rootOf.get(thread.id) ?? thread.id))),
      ],
    };
  }

  // A filter shows the rows with a match at or under them, and under each row
  // only the subthreads that match or lead to one. Its groups count the matches.
  const filterOf = (matches: (thread: PluginSidebarThread) => boolean) => {
    const match = (thread: PluginSidebarThread) => tagged(thread) && !isSnoozed(thread) && matches(thread);
    const shown = withMatches(trees, match);
    return { shown, rows: awake.filter((row) => shown.has(row.id)), count: (rows: readonly PluginSidebarThread[]) => rows.flatMap(treeOf).filter(match).length };
  };

  if (input.view === "projects") {
    const predicate = smart === null ? () => true : machineId !== null ? onMachine : sets[smart as SmartId];
    const filter = smart ? filterOf(predicate) : null;
    const shown = filter?.shown ?? tagShown;
    const rows = filter?.rows ?? awake;
    const projects = groupByProject([...rows.filter((r) => r.isPinned), ...rows.filter((r) => !r.isPinned)]);
    const groups: TriageGroup[] = projects.map(({ projectId, threads }) => {
      const name = input.projectName(projectId) ?? "Other";
      const members = threads.flatMap(treeOf).filter((t) => tagged(t) && (!smart || !isSnoozed(t)) && predicate(t));
      return {
        id: `by-project:${projectId}`, title: name, threads, project: { id: projectId, name },
        attention: members.filter((t) => attentionNeeded(assess(t))).length,
        count: members.length, limit: shown ? undefined : 15,
      };
    });
    if (!smart && snoozed.length) groups.push(snoozedGroup(snoozed));
    return { groups, shown, smartCounts, machineCounts };
  }

  // One machine's threads, across every section.
  if (machineId !== null) {
    const host = machines?.hosts.find((candidate) => candidate.id === machineId);
    const filter = filterOf(onMachine);
    return {
      smartCounts,
      machineCounts,
      shown: filter.shown,
      groups: [
        {
          id: smart!,
          title: `On ${host ? machineLabel(host.name) : "machine"}`,
          threads: filter.rows,
          count: filter.count(filter.rows),
          dynamic: { glyph: "terminal", tone: tone("muted") },
        },
      ],
    };
  }

  // A smart filter narrows the list to that computed set, keeping your sections.
  // Done stays one flat list, so Archive all has one place to act on.
  if (smart !== null && smart !== "done") {
    const entry = SMART.find((candidate) => candidate.id === smart)!;
    const filter = filterOf(sets[smart as SmartId]);
    const { sections: bySection, loose } = groupBySection(filter.rows, sectionKeys, (thread) => sectionKey(thread.sectionId));
    const filtered: TriageGroup[] =
      loose.length > 0 ? [{ id: `smart:${smart}`, title: entry.label, threads: loose, count: filter.count(loose), dynamic: { glyph: entry.glyph, tone: entry.tone } }] : [];
    for (const { key, threads: matches } of bySection) {
      const lane = lanes.find((candidate) => sectionKey(candidate.sectionId) === key);
      const section = lane ? null : otherSections.find((candidate) => candidate.id === key);
      const count = filter.count(matches);
      // "smart:" ids stay expanded: a filter's matches can't hide in a collapsed section.
      if (lane) {
        filtered.push({ id: `smart:${smart}:${key}`, title: lane.id === "active" ? entry.label : lane.title, threads: matches, count, section: { id: lane.sectionId, name: lane.title, isLane: true } });
      } else if (section) {
        filtered.push({ id: `smart:${smart}:${key}`, title: section.name, threads: matches, count, section: { id: section.id, name: section.name, isLane: false } });
      } else {
        filtered.push({ id: `smart:${smart}:${key}`, title: entry.label, threads: matches, count, dynamic: { glyph: entry.glyph, tone: entry.tone } });
      }
    }
    return { smartCounts, machineCounts, shown: filter.shown, groups: filtered };
  }
  if (smart !== null) {
    const entry = SMART.find((candidate) => candidate.id === smart)!;
    const filter = filterOf(sets[smart as SmartId]);
    // Archiving a row takes its subthreads with it, so only the rows are sent.
    const members = filter.rows;
    return {
      smartCounts,
      machineCounts,
      shown: filter.shown,
      groups: [
        {
          id: `smart:${smart}`,
          title: entry.label,
          threads: members,
          count: filter.count(members),
          dynamic: { glyph: entry.glyph, tone: entry.tone },
          ...(members.length > 0 ? { action: "archive-all" as const } : {}),
        },
      ],
    };
  }

  const waitingLane = lanes.find((lane) => lane.id === "waiting");
  // A row and the subthreads under it that show (with a tag filter, only those leading to a tag).
  const shownTree = (row: PluginSidebarThread) => (tagShown ? treeOf(row).filter((thread) => tagShown.has(thread.id)) : treeOf(row));
  // A row needs you when it or a subthread under it does.
  const needing = (row: PluginSidebarThread) => shownTree(row).filter(needs).length;
  // Urgency travels up the tree, including when the child is folded.
  const kinds = new Map(awake.map((row) => [row.id, new Set(shownTree(row).map((t) => assess(t).kind))]));
  const has = (row: PluginSidebarThread, kind: ThreadKind) => kinds.get(row.id)?.has(kind);
  const pinned = awake.filter((thread) => thread.isPinned);
  const stuck = awake.filter((row) => !row.isPinned && has(row, "stuck") && !has(row, "reply"));
  const stuckIds = new Set(stuck.map((row) => row.id));
  const claimed = (row: PluginSidebarThread) => stuckIds.has(row.id) || (queue ? queue.rows.has(row.id) : needing(row) > 0);
  const attention = awake.filter((thread) => !thread.isPinned && !stuckIds.has(thread.id) && needing(thread) > 0);
  const rest = awake.filter((thread) => !thread.isPinned && !claimed(thread) && !doneRow(thread));
  const placement = (row: PluginSidebarThread) => {
    if (row.sectionId !== null) return "filed";
    if (has(row, "running")) return "running";
    if (has(row, "waiting")) return "waiting";
    if (has(row, "ready")) return "ready";
    return "open";
  };

  const result: TriageGroup[] = [];
  if (pinned.length > 0) result.push({ id: "pinned", title: "Pinned", threads: pinned });
  if (queue) {
    // Each entry's row, in queue order: a subthread's entry stands for the row it sits under, once.
    const placed = new Set(stuckIds);
    const rows = (entries: readonly NowEntry[]) =>
      entries.flatMap((entry) => {
        const row = rowById.get(rootOf.get(entry.thread.id) ?? "");
        if (!row || placed.has(row.id) || !visibleIds.has(row.id)) return [];
        placed.add(row.id);
        return [row];
      });
    result.push({ id: "now", title: "Now", threads: rows(queue.now), limit: NOW_ROWS, dynamic: { glyph: "star", tone: tone("accent") } });
    result.push({ id: "moving", title: "Moving", threads: rows(queue.moving), defaultCollapsed: true, dynamic: { glyph: "hourglass", tone: tone("muted") } });
  } else {
    result.push({
      id: "needs-me",
      title: "Needs me",
      threads: attention,
      count: attention.reduce((sum, row) => sum + needing(row), 0),
      dynamic: { glyph: "question", tone: tone("needs") },
    });
  }
  if (stuck.length) {
    result.push({ id: "stalled", title: "Stuck", threads: stuck, dynamic: { glyph: "alert", tone: tone("failed") },
      ...(stuck.every(isStalled) ? { action: "nudge-all" as const } : {}) });
  }
  // Existing workspaces can still split their unfiled lane by project.
  const legacy = input.groupByProject;
  if (!legacy) {
    const running = rest.filter((row) => placement(row) === "running");
    const waiting = rest.filter((row) => placement(row) === "waiting");
    const ready = rest.filter((row) => placement(row) === "ready");
    if (running.length) result.push({ id: "running", title: "Running", threads: running, dynamic: { glyph: "spinner", tone: tone("running") } });
    if (!waitingLane && waiting.length) result.push({ id: "waiting", title: "Waiting", threads: waiting, dynamic: { glyph: "hourglass", tone: tone("muted") } });
    if (ready.length) result.push({ id: "ready", title: "Ready to go", threads: ready, defaultCollapsed: true, dynamic: { glyph: "check", tone: tone("ready") } });
  }
  const inActive = (row: PluginSidebarThread) => legacy
    ? row.sectionId === null && !(waitingLane && placement(row) === "waiting")
    : placement(row) === "open";
  for (const key of sectionKeys) {
    const lane = lanes.find((candidate) => sectionKey(candidate.sectionId) === key);
    // A workspace grouped by project shows its unfiled threads one project at a time.
    // With none, the Open lane stays, so there's still somewhere to drop.
    const unfiled = lane?.id === "active" && input.groupByProject ? rest.filter(inActive) : [];
    if (unfiled.length > 0) {
      for (const { projectId, threads: members } of groupByProject(unfiled)) {
        result.push({
          id: `project:${projectId}`,
          title: input.projectName(projectId) ?? "Other",
          threads: members,
          limit: 15,
          project: { id: projectId, name: input.projectName(projectId) ?? "Other" },
          action: "make-workspace",
        });
      }
      continue;
    }
    if (lane) {
      result.push({
        id: `lane:${lane.id}`,
        title: lane.id === "active" ? "Open" : lane.title,
        hint: lane.key,
        threads: rest.filter((thread) =>
          lane.id === "waiting" ? thread.sectionId === lane.sectionId || placement(thread) === "waiting" : lane.id === "active" ? inActive(thread) : thread.sectionId === lane.sectionId,
        ),
        ...(lane.id === "waiting" ? { auto: true } : {}),
        defaultCollapsed: lane.id === "low" || lane.id === "later",
        limit: lane.id === "active" ? 25 : 15,
        section: { id: lane.sectionId, name: lane.title, isLane: true },
      });
      continue;
    }
    const section = otherSections.find((candidate) => candidate.id === key);
    if (!section) continue;
    result.push({
      id: `section:${section.id}`,
      title: section.name,
      threads: rest.filter((thread) => thread.sectionId === section.id),
      defaultCollapsed: true,
      section: { id: section.id, name: section.name, isLane: false },
    });
  }
  const firstUser = result.find((group) => group.section !== undefined);
  if (firstUser) firstUser.firstUserGroup = true;
  // Archive all sends only the rows: bb archives their subthreads with them.
  const done = awake.filter((thread) => !thread.isPinned && !claimed(thread) && doneRow(thread));
  result.push({
    id: "done",
    title: "Done",
    threads: done,
    defaultCollapsed: true,
    dynamic: { glyph: "check", tone: tone("ready") },
    ...(done.length > 0 ? { action: "archive-all" as const } : {}),
  });
  result.push(snoozedGroup(snoozed.filter((thread) => !queue?.rows.has(thread.id))));
  return { groups: result, smartCounts, machineCounts, shown: tagShown };
}

// --- reason lines -------------------------------------------------------------------

/** Why a row is where it is, in a few words: "Waiting for your answer", "Checks failed on #12". */
export type TriageReason = { text: string; detail: string; showPr: boolean; urgent: boolean; blocker?: Blocker };

/**
 * A row's reason line. `queued`: its Now or Moving entry, if any. `fromSubthread`:
 * the entry is a folded-away subthread's, shown on the row that holds it. Only a
 * thread that holds the ball, or one in Now or Moving, has one.
 */
export function triageReason(
  thread: PluginSidebarThread,
  queued: NowEntry | undefined,
  fromSubthread: boolean,
  { state, nowEnabled, now, briefOf }: { state: FlowState | null; nowEnabled: boolean; now: number; briefOf?: (threadId: string) => ConductorBrief | undefined },
): TriageReason | undefined {
  if (!state) return undefined;
  const ranked = queued ?? entryFor(sidebarNowThread(thread, false), state, now);
  const entry = nowEnabled ? ranked : { ...ranked, dueAt: null };
  const blocker = blockerFor(entry.thread, state);
  let label: string;
  if (blocker) label = BLOCKER_LABEL[blocker];
  else switch (entry.state) {
    case "blocked":
      label = entry.thread.blocked === "input" ? "Waiting for your answer" : thread.queuedWork === "failed" ? "Queued reply failed" : "Run failed";
      break;
    case "yours":
      label = "Waiting for your answer";
      break;
    case "go":
      label = "Waiting for your go-ahead";
      break;
    case "stalled":
      label = "Agent hasn’t reported back";
      break;
    case "pr":
      label = sidebarPrReason(actionablePr(entry.thread, state))!;
      break;
    default:
      if (!queued) return undefined;
      label = reasonLabel({ ...entry, dueAt: null }, state, now);
  }
  if (entry.dueAt !== null) label = `${formatDue(entry.dueAt, new Date(now))} · ${label}`;
  // A specific blocker stays visible even when a conductor has also briefed the thread.
  const brief = briefOf?.(entry.thread.id);
  const detail = [
    blocker === "release" && state.watching[entry.thread.id]?.label,
    brief && headlineOf(brief.item, 200),
    brief?.item.recommendation && `→ ${brief.item.recommendation}`,
    reasonLabel(entry, state, now),
    fromSubthread && "In a folded subthread",
  ]
    .filter(Boolean)
    .join("\n");
  return {
    blocker,
    text: brief && !blocker ? headlineOf(brief.item, 60) : label,
    detail,
    showPr: (entry.state === "pr" || !!blocker) && !fromSubthread,
    urgent:
      entry.state === "blocked" ||
      (entry.dueAt !== null && entry.dueAt - now <= DUE_NOW_MS) ||
      (["yours", "cold", "stalled", "go"].includes(entry.state) && now - entry.since > OVERDUE_WAIT_MS),
  };
}

// --- section layout --------------------------------------------------------------------

/** Where the sidebar keeps which groups you folded; the palette reads it to match. */
export type SidebarView = "triage" | "projects" | "last-updated";
const VIEW_KEY = "jb-flow:sidebar-view";
export const viewKey = (workspace: string | null) => `${VIEW_KEY}:${JSON.stringify(workspace)}`;
export function sidebarView(workspace: string | null): SidebarView {
  try {
    const value = localStorage.getItem(viewKey(workspace)) ?? localStorage.getItem(VIEW_KEY);
    return value === "last-updated" || value === "projects" ? value : "triage";
  } catch { return "triage"; }
}
export const COLLAPSE_KEY = "jb-flow:collapsed";

export const foldStorage = (workspace: string | null, view: SidebarView) =>
  workspace === null && view === "triage" ? COLLAPSE_KEY : `${COLLAPSE_KEY}:${JSON.stringify([workspace, view])}`;

/** Order key for a section; the unfiled lane has no id. */
export const ACTIVE_DROP = "__active";
export const sectionKey = (id: string | null) => id ?? ACTIVE_DROP;

/** Saved order first; sections it doesn't know yet go right after their default predecessor. */
export function mergeOrder(saved: readonly string[], defaults: readonly string[]): string[] {
  const result = saved.filter((key, index) => defaults.includes(key) && saved.indexOf(key) === index);
  defaults.forEach((key, index) => {
    if (result.includes(key)) return;
    const previous = defaults.slice(0, index).reverse().find((candidate) => result.includes(candidate));
    result.splice(previous === undefined ? 0 : result.indexOf(previous) + 1, 0, key);
  });
  return result;
}

/**
 * Your own sections the list shows besides the lanes: in a workspace tab, the
 * workspace's sections and any that hold one of its threads.
 */
export function otherSectionsOf<Section extends { id: string; name: string }>({
  sections,
  lanes,
  snoozedSectionId,
  selectedWorkspace,
  workspaceSectionIds,
  threads,
}: {
  sections: readonly Section[];
  lanes: readonly Lane[];
  snoozedSectionId: string | null | undefined;
  selectedWorkspace: string | null;
  workspaceSectionIds: readonly string[] | undefined;
  threads: readonly PluginSidebarThread[];
}): Section[] {
  const laneIds = new Set(lanes.map((lane) => lane.sectionId));
  const holding = new Set(threads.flatMap((thread) => (!thread.isArchived && !thread.isHidden && thread.sectionId !== null ? [thread.sectionId] : [])));
  return sections.filter(
    (section) =>
      !laneIds.has(section.id) &&
      section.id !== snoozedSectionId &&
      (selectedWorkspace === null || workspaceSectionIds?.includes(section.id) || holding.has(section.id)),
  );
}

/** Lanes and your own sections in one order, the saved one first. */
export function sectionKeysOf(lanes: readonly Lane[], otherSections: readonly { id: string }[], saved: readonly string[]): string[] {
  return mergeOrder(saved, [...lanes.map((lane) => sectionKey(lane.sectionId)), ...otherSections.map((section) => section.id)]);
}

// --- the palette's view ----------------------------------------------------------------

/** One sidebar group as the palette lists it: its rows, and whether the sidebar has it folded. */
export type PaletteTriageGroup = { id: string; title: string; threadIds: string[]; count: number; collapsed: boolean };

/** What the palette needs from the sidebar's model to list, filter and rank threads its way. */
export type PaletteTriage = {
  /** The sidebar's groups, in its order, without the empty ones. */
  groups: PaletteTriageGroup[];
  /** Each smart filter's threads, subthreads included. */
  sets: Record<SmartId, ReadonlySet<string>>;
  /** What the sidebar's filter chips count. */
  counts: Record<SmartId, number>;
  /** Each thread in Now (and the row it brings in) by its place in the queue. */
  nowRank: ReadonlyMap<string, number>;
  /** Threads in Moving, and the rows they bring in. */
  moving: ReadonlySet<string>;
  /** Each thread's machine, by name, when bb knows it. */
  hosts: Readonly<Record<string, string>>;
};

export type PaletteTriageView = PaletteTriage & {
  /** Now and Moving entries, for reason lines. */
  entries: ReadonlyMap<string, NowEntry>;
};

/**
 * The sidebar's groups, filters and Now for the palette: the same model, run on
 * the same threads (the workspace tab's), so both agree on what needs you.
 * `collapsed` is the sidebar's saved fold state; a group it has no entry for
 * uses its default.
 */
export function paletteTriage(input: {
  allThreads?: readonly PluginSidebarThread[];
  threads: readonly PluginSidebarThread[];
  state: FlowState | null;
  lanes: readonly Lane[];
  otherSections: readonly { id: string; name: string }[];
  sectionKeys: readonly string[];
  createdOrder: boolean;
  groupByProject: boolean;
  view?: SidebarView;
  projectName: (projectId: string) => string | undefined;
  nowEnabled: boolean;
  activeThreadId: string | null;
  branchPr?: (thread: PluginSidebarThread) => BranchPrState | null | undefined;
  collapsed: Readonly<Record<string, boolean>>;
  now: number;
}): PaletteTriageView {
  const forest = triageForest(input.threads, input.createdOrder, input.allThreads);
  const queue = triageQueue(forest, input.state, { nowEnabled: input.nowEnabled, activeThreadId: input.activeThreadId, now: input.now });
  const sets = triageSets({ forest, state: input.state, activeThreadId: input.activeThreadId, branchPr: input.branchPr, now: input.now });
  const model = triageGroups({
    forest,
    queue,
    sets,
    state: input.state,
    lanes: input.lanes,
    otherSections: input.otherSections,
    sectionKeys: input.sectionKeys,
    sectionKey,
    createdOrder: input.createdOrder,
    groupByProject: input.groupByProject,
    view: input.view,
    projectName: input.projectName,
    smart: null,
    tagFilter: null,
    lastUpdated: input.view === "last-updated",
  });
  const groups = model.groups
    .filter((group) => group.threads.length > 0)
    .map((group) => ({
      id: group.id,
      title: group.title,
      threadIds: group.threads.map((thread) => thread.id),
      count: group.count ?? group.threads.length,
      collapsed: input.collapsed[group.id] ?? group.defaultCollapsed ?? false,
    }));
  const membersOf = (id: SmartId) => new Set(forest.liveThreads.filter(sets.sets[id]).map((thread) => thread.id));
  const nowRank = new Map<string, number>();
  const moving = new Set<string>();
  queue?.now.forEach((entry, position) => {
    for (const id of [entry.thread.id, forest.rootOf.get(entry.thread.id)]) if (id !== undefined && !nowRank.has(id)) nowRank.set(id, position);
  });
  for (const entry of queue?.moving ?? []) {
    moving.add(entry.thread.id);
    const row = forest.rootOf.get(entry.thread.id);
    if (row !== undefined && !nowRank.has(row)) moving.add(row);
  }
  const machines = input.state?.machines;
  const hostNames = new Map((machines?.hosts ?? []).map((host) => [host.id, machineLabel(host.name)]));
  const hosts: Record<string, string> = {};
  for (const thread of forest.liveThreads) {
    const name = hostNames.get(threadHost(thread, machines) ?? "");
    if (name) hosts[thread.id] = name;
  }
  return {
    groups,
    sets: Object.fromEntries(SMART.map((entry) => [entry.id, membersOf(entry.id)])) as unknown as Record<SmartId, ReadonlySet<string>>,
    counts: model.smartCounts,
    nowRank,
    moving,
    hosts,
    entries: queue?.entries ?? new Map(),
  };
}
