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
import { needsMe, replyQueued } from "./needs-me.ts";
import { DUE_NOW_MS, actionablePr, entryFor, nowQueue, reasonLabel, sidebarNowThread, sidebarPrReason, type NowEntry } from "./now-model.ts";
import { groupByProject, groupBySection, quietFor, sortRows } from "./sidebar-groups.ts";
import { childrenByParent, rootIds, topLevel, treesOf, withMatches, withRows } from "./subthreads.ts";
import { tone } from "./tone.ts";
import { formatDue } from "./when.ts";

/** A promise to report back counts as stalled after this long idle (matches awaiting.ts). */
export const STALLED_AFTER_MS = 60 * 60_000;
/** An unfiled thread counts as done only after this long without activity. */
export const DONE_AFTER_MS = 2 * 3_600_000;
/** How many Now rows show before "Show N more". The list only helps while it's short. */
export const NOW_ROWS = 7;
/** Waiting this long on you turns the row's reason amber. */
export const OVERDUE_WAIT_MS = 24 * 3_600_000;

// --- smart filters (computed sets, not your sections) --------------------------------

export type SmartId = "needs" | "stalled" | "yourMove" | "readyToGo" | "running" | "prAction" | "readyToMerge" | "autopilot" | "done";
/** A smart filter, or one machine's threads (`machine:<hostId>`). */
export type TriageFilter = SmartId | `machine:${string}`;
export const SMART: ReadonlyArray<{ id: SmartId; label: string; glyph: GlyphName; tone: string; hint: string }> = [
  { id: "needs", label: "Needs me", glyph: "question", tone: tone("needs"), hint: "Waiting for your input, failed, or finished and unread" },
  { id: "stalled", label: "Stalled", glyph: "hourglass", tone: tone("needs"), hint: "The agent said it would report back, but has been idle for over an hour. Nudge it" },
  { id: "yourMove", label: "Your move", glyph: "question", tone: tone("accent"), hint: "You've read it, but the agent's last message asks you to decide, answer or act" },
  { id: "readyToGo", label: "Ready to go", glyph: "check", tone: "text-muted-foreground", hint: "The agent has next steps lined up and is waiting for your go. Nothing is stuck" },
  { id: "running", label: "Running", glyph: "spinner", tone: tone("running"), hint: "Agents working right now" },
  { id: "prAction", label: "PR action", glyph: "pr", tone: tone("failed"), hint: "An open PR has failing checks, requested changes or conflicts" },
  { id: "readyToMerge", label: "Ready to merge", glyph: "pr", tone: tone("ready"), hint: "An open PR is green and ready" },
  { id: "autopilot", label: "Autopilot", glyph: "hourglass", tone: tone("merged"), hint: "Waiting on CI, a release or a usage-limit reset; you'll be pinged" },
  { id: "done", label: "Done", glyph: "check", tone: tone("ready"), hint: "Unfiled threads with nothing left to do: their PRs are merged or closed, or they never had one and you've read them" },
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
export type BranchPrState = { url: string; state: string };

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
};

export function triageForest(threads: readonly PluginSidebarThread[], createdOrder: boolean): TriageForest {
  const liveThreads = threads.filter((thread) => !thread.isHidden && !thread.isArchived);
  const liveRows = topLevel(liveThreads);
  const subthreads = childrenByParent(sortRows(liveThreads, createdOrder));
  const trees = treesOf(liveRows, subthreads);
  return { liveThreads, liveRows, subthreads, trees, rootOf: rootIds(trees) };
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
  /** Each smart filter's test, for one thread (a subthread counts on its own). */
  sets: Record<SmartId, (thread: PluginSidebarThread) => boolean>;
  needs: (thread: PluginSidebarThread) => boolean;
  busy: (thread: PluginSidebarThread) => boolean;
  isStalled: (thread: PluginSidebarThread) => boolean;
  /** A row with nothing left to do, and nothing under it either. */
  doneRow: (row: PluginSidebarThread) => boolean;
  /** An unfiled thread that waits on someone else: Waiting takes it. */
  waitsOnOthers: (thread: PluginSidebarThread) => boolean;
};

const SETTLED = new Set(["merged", "closed"]);

export function triageSets({ forest, state, activeThreadId, branchPr, now }: TriageSetsInput): TriageSets {
  const { trees, rootOf, liveRows } = forest;
  const treeOf = (row: PluginSidebarThread) => trees.get(row.id) ?? [row];
  const rowById = new Map(liveRows.map((row) => [row.id, row]));
  const needs = (thread: PluginSidebarThread) => needsMe(thread, state?.awaiting);
  const busy = (thread: PluginSidebarThread) => thread.status === "active" || thread.status === "starting";
  // Promised to report back, but nothing is running and nothing is watching for it.
  const isStalled = (thread: PluginSidebarThread) =>
    !busy(thread) &&
    !replyQueued(thread) &&
    state?.promised[thread.id] !== undefined &&
    state?.watching[thread.id] === undefined &&
    quietFor(thread, now) > STALLED_AFTER_MS;
  const tracked = (thread: PluginSidebarThread) => state?.threadPrs[thread.id] ?? [];
  const openPrs = (thread: PluginSidebarThread) => tracked(thread).filter((pr) => pr.state === "open" || pr.state === "draft");
  // The thread's PR states: the ones it created, and its branch's, which bb may have
  // opened. Null while its branch PR is still loading.
  const prStates = (thread: PluginSidebarThread): string[] | null => {
    const states: Array<{ url: string; state: string }> = tracked(thread).map((pr) => ({ url: pr.url.toLowerCase(), state: pr.state }));
    const branch = branchPr?.(thread);
    if (branch === undefined && branchPr !== undefined) return null;
    if (branch) {
      const url = branch.url.toLowerCase();
      const known = states.find((pr) => pr.url === url);
      // GitHub can't reopen a merged PR: an older snapshot doesn't undo a merge.
      if (!known) states.push({ url, state: branch.state });
      else if (known.state !== "merged") known.state = branch.state;
    }
    return states.map((pr) => pr.state);
  };
  // Nothing left to do or watch. A thread you just worked in, or are looking at,
  // isn't finished yet, and one with no PR needs you to have read it.
  const finished = (thread: PluginSidebarThread) => {
    if (
      thread.id === activeThreadId ||
      quietFor(thread, now) <= DONE_AFTER_MS ||
      busy(thread) ||
      needs(thread) ||
      state?.watching[thread.id] !== undefined ||
      state?.awaiting[thread.id] !== undefined ||
      state?.readyToGo?.[thread.id] !== undefined ||
      isStalled(thread)
    )
      return false;
    const prs = prStates(thread);
    if (prs === null) return false;
    if (prs.length > 0) return prs.every((pr) => SETTLED.has(pr));
    // No PR: done once read, unless the agent is waiting on someone else (Waiting holds it).
    return !thread.isUnread && state?.waitingOthers[thread.id] === undefined;
  };
  // Only unfiled rows: anything you put in a section stays there. Archiving a
  // thread archives its subthreads with it (bb does), so a row is done only when
  // everything under it is finished too.
  const doneRows = new Map<string, boolean>();
  const doneRow = (row: PluginSidebarThread) => {
    let done = doneRows.get(row.id);
    if (done === undefined) {
      done = row.sectionId === null && treeOf(row).every(finished);
      doneRows.set(row.id, done);
    }
    return done;
  };
  const sets: Record<SmartId, (thread: PluginSidebarThread) => boolean> = {
    needs,
    stalled: isStalled,
    yourMove: (thread) => !busy(thread) && !replyQueued(thread) && !needs(thread) && state?.awaiting[thread.id] !== undefined,
    readyToGo: (thread) => !busy(thread) && !replyQueued(thread) && !needs(thread) && state?.readyToGo?.[thread.id] !== undefined,
    running: busy,
    prAction: (thread) =>
      !busy(thread) && openPrs(thread).some((pr) => ["checks_failed", "changes_requested", "conflicts"].includes(pr.attention)),
    readyToMerge: (thread) => !busy(thread) && openPrs(thread).some((pr) => pr.attention === "ready_to_merge"),
    autopilot: (thread) => state?.watching[thread.id] !== undefined,
    // A subthread goes with its row: it's done when the row is.
    done: (thread) => {
      const row = rowById.get(rootOf.get(thread.id) ?? "");
      return row !== undefined && doneRow(row);
    },
  };
  // Waiting on someone else: the agent said so, or every open PR waits on a reviewer.
  // Only unfiled threads move automatically; your own sections stay as you set them.
  const waitsOnOthers = (thread: PluginSidebarThread) => {
    if (thread.sectionId !== null || busy(thread) || needs(thread) || isStalled(thread)) return false;
    if (state?.awaiting[thread.id] !== undefined) return false;
    if (state?.waitingOthers[thread.id] !== undefined) return true;
    const open = openPrs(thread);
    return open.length > 0 && open.every((pr) => pr.attention === "review_requested");
  };
  return { sets, needs, busy, isStalled, doneRow, waitsOnOthers };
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
  /** Your section behind this group (null = the unsectioned Active lane). */
  section?: { id: string | null; name: string; isLane: boolean };
  /** One project's share of the Active lane, in a workspace grouped by project. */
  project?: { id: string; name: string };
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
  /** The workspace splits its unfiled Active threads by project. */
  groupByProject: boolean;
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
  const { sets, needs, isStalled, doneRow, waitsOnOthers } = triage;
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
  const isSnoozed = (thread: PluginSidebarThread) => snoozedSectionId !== null && thread.sectionId === snoozedSectionId;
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
  const counted = awake.flatMap(treeOf).filter((thread) => tagged(thread) && (!lastUpdated || !isSnoozed(thread)));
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
    const match = (thread: PluginSidebarThread) => tagged(thread) && matches(thread);
    const shown = withMatches(trees, match);
    return { shown, rows: awake.filter((row) => shown.has(row.id)), count: (rows: readonly PluginSidebarThread[]) => rows.flatMap(treeOf).filter(match).length };
  };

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
        filtered.push({ id: `smart:${smart}:${key}`, title: lane.title, threads: matches, count, section: { id: lane.sectionId, name: lane.title, isLane: true } });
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
  const inActive = (thread: PluginSidebarThread) => thread.sectionId === null && !(waitingLane && waitsOnOthers(thread));
  // A row and the subthreads under it that show (with a tag filter, only those leading to a tag).
  const shownTree = (row: PluginSidebarThread) => (tagShown ? treeOf(row).filter((thread) => tagShown.has(thread.id)) : treeOf(row));
  // A row needs you when it or a subthread under it does.
  const needing = (row: PluginSidebarThread) => shownTree(row).filter(needs).length;
  // With Now on, its groups claim their rows; with it off, Needs me does.
  const claimed = (thread: PluginSidebarThread) => (queue ? queue.rows.has(thread.id) : needing(thread) > 0);
  const stalled = awake.filter((thread) => !thread.isPinned && !claimed(thread) && isStalled(thread));
  const pinned = awake.filter((thread) => thread.isPinned);
  const attention = awake.filter((thread) => !thread.isPinned && needing(thread) > 0);
  const rest = awake.filter((thread) => !thread.isPinned && !claimed(thread) && !isStalled(thread) && !doneRow(thread));

  const result: TriageGroup[] = [];
  if (pinned.length > 0) result.push({ id: "pinned", title: "Pinned", threads: pinned });
  if (queue) {
    // Each entry's row, in queue order: a subthread's entry stands for the row it sits under, once.
    const placed = new Set<string>();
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
  if (stalled.length > 0) {
    result.push({ id: "stalled", title: "Stalled", threads: stalled, dynamic: { glyph: "hourglass", tone: tone("needs") }, action: "nudge-all" });
  }
  for (const key of sectionKeys) {
    const lane = lanes.find((candidate) => sectionKey(candidate.sectionId) === key);
    // A workspace grouped by project shows its unfiled threads one project at a time.
    // With none, the plain Active lane stays, so there's still somewhere to drop.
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
        title: lane.title,
        hint: lane.key,
        threads: rest.filter((thread) =>
          lane.id === "waiting" ? thread.sectionId === lane.sectionId || waitsOnOthers(thread) : lane.id === "active" ? inActive(thread) : thread.sectionId === lane.sectionId,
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
export type TriageReason = { text: string; detail: string; showPr: boolean; urgent: boolean };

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
  let label: string;
  switch (entry.state) {
    case "blocked":
      label = entry.thread.blocked === "input" ? "Waiting for your answer" : "Run failed";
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
  // A thread the conductor briefed says what's needed instead of who holds it.
  const brief = briefOf?.(entry.thread.id);
  const detail = [
    brief && headlineOf(brief.item, 200),
    brief?.item.recommendation && `→ ${brief.item.recommendation}`,
    reasonLabel(entry, state, now),
    fromSubthread && "In a folded subthread",
  ]
    .filter(Boolean)
    .join("\n");
  return {
    text: brief ? headlineOf(brief.item, 60) : label,
    detail,
    showPr: entry.state === "pr" && !fromSubthread,
    urgent:
      entry.state === "blocked" ||
      (entry.dueAt !== null && entry.dueAt - now <= DUE_NOW_MS) ||
      (["yours", "cold", "stalled", "go"].includes(entry.state) && now - entry.since > OVERDUE_WAIT_MS),
  };
}
