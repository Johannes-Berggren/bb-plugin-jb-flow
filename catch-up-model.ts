// Catch up's model: which threads are in the deck, their order, and the session
// behind it (each card's outcome, undo, new arrivals). The deck is one queue:
// every thread that waits on you, read or not, as Now ranks them, then what's
// unread. Pure (no React, no SDK at runtime) so node:test covers it;
// catch-up.tsx renders it and owns every side effect. server.ts uses countSince
// for the "since you looked" line.
import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import type { FlowState } from "./server";
import { needsMe } from "./needs-me.ts";
import { needsYouNow, nowQueue, sidebarNowThread, type NowEntry } from "./now-model.ts";
import { forest } from "./subthreads.ts";

/** Opens Catch up; the command, the palette and the home page dispatch it. */
export const CATCH_UP_EVENT = "jb-flow:catch-up";

export type CatchUpThread = Pick<
  PluginSidebarThread,
  | "id"
  | "status"
  | "indicator"
  | "hasPendingInteraction"
  | "isUnread"
  | "isArchived"
  | "isHidden"
  | "isPinned"
  | "queuedWork"
  | "parentThreadId"
  | "originKind"
  | "sectionId"
  | "latestAttentionAt"
  | "lastReadAt"
>;
export type CatchUpFlow = Pick<
  FlowState,
  "awaiting" | "blockers" | "promised" | "waitingOthers" | "readyToGo" | "watching" | "focused" | "due" | "snoozes" | "snoozedSectionId" | "threadPrs"
>;

const ACTIONABLE_PRS = new Set(["conflicts", "checks_failed", "changes_requested", "ready_to_merge"]);

export const isBusy = (thread: Pick<CatchUpThread, "status">) =>
  thread.status === "starting" || thread.status === "active" || thread.status === "stopping";
const waitsOnYou = (thread: Pick<CatchUpThread, "hasPendingInteraction" | "indicator">) =>
  thread.hasPendingInteraction || thread.indicator === "waiting-for-input";
const snoozed = (thread: Pick<CatchUpThread, "id" | "sectionId">, flow: CatchUpFlow | null) =>
  flow?.snoozes[thread.id] !== undefined || (flow?.snoozedSectionId != null && thread.sectionId === flow.snoozedSectionId);

/**
 * An update worth a card: unread, visible, awake and top-level (forks count: you
 * made them). A running thread joins when it finishes, unless it's already
 * waiting on you. Threads that wait on you are in the deck whatever this says.
 */
export function eligible(thread: CatchUpThread, flow: CatchUpFlow | null): boolean {
  if (!thread.isUnread || thread.isArchived || thread.isHidden || snoozed(thread, flow)) return false;
  if (thread.parentThreadId !== null && thread.originKind !== "fork") return false;
  return !isBusy(thread) || waitsOnYou(thread);
}

/** What kind of card: 0 needs your input · 1 failed · 2 your move · 3 a PR to act on · 4 an update. */
export type Tier = 0 | 1 | 2 | 3 | 4;
export const TIER_LABEL: Record<Tier, string> = {
  0: "Needs your input",
  1: "Failed",
  2: "Your move",
  3: "PR to act on",
  4: "Update",
};

export function tier(thread: CatchUpThread, flow: CatchUpFlow | null): Tier {
  if (waitsOnYou(thread)) return 0;
  if (thread.status === "error" || thread.indicator === "unread-error") return 1;
  if (flow?.awaiting[thread.id] !== undefined) return 2;
  const prs = flow?.threadPrs[thread.id] ?? [];
  if (prs.some((pr) => (pr.state === "open" || pr.state === "draft") && ACTIONABLE_PRS.has(pr.attention))) return 3;
  return 4;
}

export type Queued<T> = {
  thread: T;
  tier: Tier;
  /** It waits on you, read or not: in Now, or in Needs me. Only an answer, a snooze or an archive settles it. */
  needs: boolean;
  /** Counted as waiting on you, the way a workspace tab counts: blocked, your answer, or a date that has passed. */
  onYou: boolean;
};

export type QueueOptions = {
  now?: number;
  /** The Now and Focus setting: with it off, what waits on you is Needs me. */
  nowEnabled?: boolean;
};

const oldestFirst = (a: Queued<CatchUpThread>, b: Queued<CatchUpThread>) =>
  a.thread.latestAttentionAt - b.thread.latestAttentionAt || (a.thread.id < b.thread.id ? -1 : a.thread.id > b.thread.id ? 1 : 0);

const entryTier = (entry: NowEntry): Tier =>
  entry.thread.blocked === "input" ? 0 : entry.thread.blocked === "failed" ? 1 : entry.state === "pr" ? 3 : 2;

/**
 * The threads that wait on you, as the sidebar ranks them: Now's entries in its
 * order (subthreads too, each with its row's pin and snooze), then what Needs me
 * holds besides, longest wait first. Now leaves pinned rows out, but a pinned
 * thread that's blocked still needs you. With Now off, Needs me is the whole of it.
 */
function waitingOnYou<T extends CatchUpThread>(live: readonly T[], flow: CatchUpFlow, now: number, nowEnabled: boolean): Queued<T>[] {
  const { members } = forest(live);
  const byId = new Map(live.map((thread) => [thread.id, thread]));
  const asleep = new Set(members.filter(({ row }) => snoozed(row, flow)).map(({ thread }) => thread.id));
  const waiting: Queued<T>[] = [];
  const ranked = new Set<string>();
  if (nowEnabled) {
    const candidates = members.filter(({ row }) => !row.isPinned).map(({ thread }) => sidebarNowThread(thread, asleep.has(thread.id)));
    for (const entry of nowQueue(candidates, flow, { now }).now) {
      const thread = byId.get(entry.thread.id);
      if (thread === undefined) continue;
      ranked.add(thread.id);
      waiting.push({ thread, tier: entryTier(entry), needs: true, onYou: needsYouNow([entry], now) > 0 });
    }
  }
  const besides = members
    .filter(({ thread }) => !ranked.has(thread.id) && !asleep.has(thread.id) && needsMe(thread, flow.awaiting, flow.blockers))
    .map(({ thread }): Queued<T> => ({ thread, tier: Math.min(tier(thread, flow), 2) as Tier, needs: true, onYou: true }))
    .sort(oldestFirst);
  return [...waiting, ...besides];
}

/**
 * The deck's order. What waits on you comes first: new asks, then the ones
 * you've read and left waiting, each as Now ranks them. Then PRs to act on, then
 * other updates, oldest first.
 */
export function buildQueue<T extends CatchUpThread>(
  threads: readonly T[],
  flow: CatchUpFlow | null,
  include: (thread: T) => boolean = () => true,
  { now = Date.now(), nowEnabled = true }: QueueOptions = {},
): Queued<T>[] {
  const live = threads.filter((thread) => !thread.isArchived && !thread.isHidden && include(thread));
  const waiting = flow ? waitingOnYou(live, flow, now, nowEnabled) : [];
  const claimed = new Set(waiting.map((entry) => entry.thread.id));
  const unread = live
    .filter((thread) => !claimed.has(thread.id) && eligible(thread, flow))
    .map((thread): Queued<T> => {
      const kind = tier(thread, flow);
      return { thread, tier: kind, needs: kind <= 2, onYou: kind <= 2 };
    })
    .sort((a, b) => a.tier - b.tier || oldestFirst(a, b));
  return [
    ...waiting.filter((entry) => entry.thread.isUnread),
    ...unread.filter((entry) => entry.needs),
    ...waiting.filter((entry) => !entry.thread.isUnread),
    ...unread.filter((entry) => !entry.needs),
  ];
}

// --- later -------------------------------------------------------------------------
// Done on a thread that still waits on you can't settle it, so it's "Later": the
// card stays out of the deck until a time (the next morning), or until the thread
// moves. It keeps its place in Now and in the tab's count all along.

export type Later = Record<string, { until: number; attentionAt: number }>;

const MORNING_HOUR = 8;
const LATER_AT_LEAST_MS = 4 * 3_600_000;

/** When a card passed now comes back: the next 08:00 that's at least four hours away. */
export function laterUntil(now: number): number {
  const morning = new Date(now);
  morning.setHours(MORNING_HOUR, 0, 0, 0);
  while (morning.getTime() - now < LATER_AT_LEAST_MS) morning.setDate(morning.getDate() + 1);
  return morning.getTime();
}

// Not by the unread flag: marking a passed card read takes a moment to land.
const passed = (thread: CatchUpThread, later: Later, now: number) => {
  const pass = later[thread.id];
  return pass !== undefined && pass.until > now && thread.latestAttentionAt <= pass.attentionAt;
};

/** The cards to deal, and the ones you've passed that still wait on you. */
export function splitLater<T extends CatchUpThread>(
  queue: readonly Queued<T>[],
  later: Later,
  now: number,
): { deck: Queued<T>[]; waiting: Queued<T>[] } {
  const deck: Queued<T>[] = [];
  const waiting: Queued<T>[] = [];
  for (const entry of queue) (passed(entry.thread, later, now) ? waiting : deck).push(entry);
  return { deck, waiting };
}

/** The passes still worth keeping, or the same object when none has run out. */
export function pruneLater(later: Later, now: number): Later {
  const kept = Object.entries(later).filter(([, pass]) => pass.until > now);
  return kept.length === Object.keys(later).length ? later : Object.fromEntries(kept);
}

/**
 * Threads still working that join the deck when they finish: unread ones, and
 * ones handled in `session` that are running again (a reply restarts the agent).
 */
export function workingThreads<T extends CatchUpThread>(
  threads: readonly T[],
  flow: CatchUpFlow | null,
  include: (thread: T) => boolean = () => true,
  session: Session | null = null,
): T[] {
  const handled = new Set<string>();
  for (const entry of session?.items ?? []) if (entry.outcome !== null && entry.outcome !== "archived") handled.add(entry.threadId);
  return threads.filter(
    (thread) =>
      (thread.isUnread || handled.has(thread.id)) &&
      !thread.isArchived &&
      !thread.isHidden &&
      !snoozed(thread, flow) &&
      (thread.parentThreadId === null || thread.originKind === "fork") &&
      isBusy(thread) &&
      !waitsOnYou(thread) &&
      include(thread),
  );
}

/** How many threads are still working and will join the deck. */
export const stillWorking = <T extends CatchUpThread>(
  threads: readonly T[],
  flow: CatchUpFlow | null,
  include: (thread: T) => boolean = () => true,
  session: Session | null = null,
): number => workingThreads(threads, flow, include, session).length;

/** "“Fix billing export” and 2 more are still working; they show up here when they finish." */
export function workingLine(titles: readonly string[]): string {
  const [first, second] = titles;
  if (first === undefined) return "";
  const quoted = (title: string) => `“${title}”`;
  if (titles.length === 1) return `${quoted(first)} is still working; it shows up here when it finishes.`;
  const names = titles.length === 2 ? `${quoted(first)} and ${quoted(second!)}` : `${quoted(first)}, ${quoted(second!)} and ${titles.length - 2} more`;
  return `${names} are still working; they show up here when they finish.`;
}

export type CatchUpBadge = { count: number; tone: "critical" | "warning" | "neutral"; label: string };

/** "8 to catch up · 3 waiting on you": the second number is the workspace tab's, less the cards passed until later. */
export function queueLine(queue: readonly Queued<unknown>[]): string {
  const need = queue.filter((item) => item.onYou).length;
  return `${queue.length} to catch up${need > 0 ? ` · ${need} waiting on you` : ""}`;
}

/** The cards the deck would deal now: the count falls as you clear them. */
export function badgeFor(queue: readonly Queued<unknown>[]): CatchUpBadge | null {
  if (queue.length === 0) return null;
  return {
    count: queue.length,
    tone: queue.some((item) => item.onYou && item.tier <= 1) ? "critical" : queue.some((item) => item.onYou) ? "warning" : "neutral",
    label: queueLine(queue),
  };
}

// --- the session -------------------------------------------------------------------
// A snapshot of the queue when you start, so cards never reorder under you. New
// arrivals join at the end, so the deck runs until nothing is left; threads read
// elsewhere are skipped.

/**
 * "later": passed on a thread that still waits on you (see Later). "answered":
 * an answer key's reply that is still inside its undo window; once it's sent
 * the card is "replied".
 */
export type Outcome = "done" | "later" | "kept" | "answered" | "replied" | "snoozed" | "archived" | "opened" | "elsewhere";
export type CatchUpItem = {
  threadId: string;
  tier: Tier;
  /** It waited on you when it was dealt. */
  needs: boolean;
  /** It was unread when it was dealt. */
  unread: boolean;
  /** When you last read it (null: never), for "since you looked". */
  since: number | null;
  outcome: Outcome | null;
  actedAt: number | null;
};
export type UndoEntry = { kind: "one"; index: number; outcome: Outcome } | { kind: "bulk"; indices: number[] };
export type Session = {
  items: CatchUpItem[];
  /** The card on screen; items.length once everything is handled. */
  index: number;
  undo: UndoEntry[];
  /** Workspace the deck covers (null: all). */
  scope: string | null;
  touchedAt: number;
};

/** Reopening within this long, with cards left, carries on where you were. */
export const RESUME_MS = 15 * 60_000;

const item = (queued: Queued<CatchUpThread>): CatchUpItem => ({
  threadId: queued.thread.id,
  tier: queued.tier,
  needs: queued.needs,
  unread: queued.thread.isUnread,
  since: queued.thread.lastReadAt,
  outcome: null,
  actedAt: null,
});

export function startSession(queue: readonly Queued<CatchUpThread>[], scope: string | null, now: number): Session {
  return { items: queue.map(item), index: 0, undo: [], scope, touchedAt: now };
}

export function resumable(session: Session | null, scope: string | null, now: number): session is Session {
  return (
    session !== null &&
    session.scope === scope &&
    now - session.touchedAt < RESUME_MS &&
    session.items.some((entry) => entry.outcome === null)
  );
}

export function current(session: Session): CatchUpItem | null {
  return session.items[session.index] ?? null;
}

/** The next card still to handle after `from`, wrapping round; items.length when none is left. */
function nextPending(items: readonly CatchUpItem[], from: number): number {
  for (let index = from + 1; index < items.length; index += 1) if (items[index]!.outcome === null) return index;
  for (let index = 0; index <= Math.min(from, items.length - 1); index += 1) if (items[index]!.outcome === null) return index;
  return items.length;
}

/** Up to `count` cards after the current one, to load ahead. */
export function upcoming(session: Session, count: number): CatchUpItem[] {
  const ahead: CatchUpItem[] = [];
  let index = session.index;
  while (ahead.length < count) {
    index = nextPending(session.items, index);
    if (index >= session.items.length || index === session.index) break;
    const next = session.items[index]!;
    if (ahead.includes(next)) break;
    ahead.push(next);
  }
  return ahead;
}

/** Handle the current card and move on. */
export function record(session: Session, outcome: Outcome, now: number): Session {
  const at = session.index;
  const entry = session.items[at];
  if (entry === undefined || entry.outcome !== null) return session;
  const items = session.items.map((candidate, index) => (index === at ? { ...candidate, outcome, actedAt: now } : candidate));
  return { ...session, items, index: nextPending(items, at), undo: [...session.undo, { kind: "one", index: at, outcome }], touchedAt: now };
}

/** A sent reply can't be taken back, so undo stops there. */
export const undoBlocked = (session: Session) => {
  const last = session.undo.at(-1);
  return last?.kind === "one" && last.outcome === "replied";
};

/** Take back the last action: its card is pending again and back on screen. */
export function undo(session: Session, now: number): { session: Session; entry: UndoEntry } | null {
  const entry = session.undo.at(-1);
  if (entry === undefined || undoBlocked(session)) return null;
  const indices = entry.kind === "one" ? [entry.index] : entry.indices;
  const items = session.items.map((candidate, index) =>
    indices.includes(index) ? { ...candidate, outcome: null, actedAt: null } : candidate,
  );
  return {
    session: { ...session, items, index: entry.kind === "one" ? entry.index : session.index, undo: session.undo.slice(0, -1), touchedAt: now },
    entry,
  };
}

/**
 * Cards still to come whose thread left the queue somewhere else (read,
 * answered, archived or snoozed) are skipped. A thread in `waiting` still waits
 * on you, so reading it doesn't take its card. The card on screen stays, so
 * nothing vanishes while you read it, and so do `ignore`d threads (an undo
 * still marking them unread).
 */
export function settle(
  session: Session,
  live: ReadonlyMap<string, CatchUpThread>,
  flow: CatchUpFlow | null,
  now: number,
  ignore: ReadonlySet<string> = new Set(),
  waiting: ReadonlySet<string> = new Set(),
): Session {
  let changed = false;
  const items = session.items.map((candidate, index) => {
    if (candidate.outcome !== null || index === session.index || ignore.has(candidate.threadId)) return candidate;
    const thread = live.get(candidate.threadId);
    const gone =
      thread === undefined || thread.isArchived || thread.isHidden || (!waiting.has(thread.id) && (!thread.isUnread || snoozed(thread, flow)));
    if (!gone) return candidate;
    changed = true;
    return { ...candidate, outcome: "elsewhere" as const, actedAt: now };
  });
  if (!changed) return session;
  const stillHere = items[session.index];
  return { ...session, items, index: stillHere && stillHere.outcome === null ? session.index : nextPending(items, session.index) };
}

/**
 * Threads that became worth a card since the deck was dealt: new ones, ones
 * you handled here that have had new activity since, and ones you passed
 * whose pass is over (`queue` is what's left after splitLater).
 */
export function freshIds(session: Session, queue: readonly Queued<CatchUpThread>[]): string[] {
  const latest = new Map<string, CatchUpItem>();
  for (const entry of session.items) latest.set(entry.threadId, entry);
  return queue
    .filter(({ thread }) => {
      const known = latest.get(thread.id);
      if (known === undefined) return true;
      if (known.outcome === null || known.outcome === "kept") return false;
      if (known.outcome === "later") return true;
      return known.actedAt !== null && thread.latestAttentionAt > known.actedAt;
    })
    .map(({ thread }) => thread.id);
}

/** Deal the new arrivals at the end, in queue order; from the end screen, the first one takes the screen. */
export function pullFresh(session: Session, queue: readonly Queued<CatchUpThread>[], now: number): Session {
  const ids = new Set(freshIds(session, queue));
  if (ids.size === 0) return session;
  const items = [...session.items, ...queue.filter(({ thread }) => ids.has(thread.id)).map(item)];
  const atEnd = session.index >= session.items.length;
  return { ...session, items, index: atEnd ? session.items.length : session.index, touchedAt: now };
}

// --- answering from the card ---------------------------------------------------------
// A card whose last reply asks one question takes the answer as a key: a number
// for that option, G to run a list of steps. The reply waits out the undo window
// before it's sent ("answered"), since a sent reply can't be taken back.

export type CardMove = {
  /** "go": steps to run. "choice": one number. "multi": several can go together, which one key can't say. */
  mode: "go" | "choice" | "multi";
  /** The line that asks: "Decision needed: which rollout?" */
  title: string;
  options: { n: number; text: string; recommended: boolean }[];
};

/** The answer a key stands for: 1 to 9 for that option, G to run every step. */
export const answerKey = (key: string): number | "go" | null => (/^[1-9]$/.test(key) ? Number(key) : key === "g" || key === "G" ? "go" : null);

/** One pick answers it: a decision with one number, or steps to run. */
export const keyAnswerable = (move: Pick<CardMove, "mode" | "options">) => move.mode !== "multi" && move.options.length > 0;

/**
 * The reply for a pick: a number answers with that option (or runs only that
 * step of a go-list), "go" runs every step. Null when the question has no
 * such answer.
 */
export function answerText(move: Pick<CardMove, "mode" | "options">, pick: number | "go"): string | null {
  if (!keyAnswerable(move)) return null;
  if (pick === "go") return move.mode === "go" ? "go" : null;
  if (!move.options.some((option) => option.n === pick)) return null;
  if (move.mode !== "go") return String(pick);
  return move.options.length === 1 ? "go" : `go ${pick}`;
}

/** The answer has been sent: the card is replied to, and undo stops there. */
export function sealAnswer(session: Session, threadId: string): Session {
  const sealed = new Set(session.items.flatMap((entry, index) => (entry.threadId === threadId && entry.outcome === "answered" ? [index] : [])));
  if (sealed.size === 0) return session;
  return {
    ...session,
    items: session.items.map((entry, index) => (sealed.has(index) ? { ...entry, outcome: "replied" as const } : entry)),
    undo: session.undo.map((entry) => (entry.kind === "one" && sealed.has(entry.index) ? { ...entry, outcome: "replied" as const } : entry)),
  };
}

/** The answer wasn't sent after all (the thread moved on, or sending failed): its card is pending again and comes round. */
export function reopenAnswer(session: Session, threadId: string, now: number): Session {
  let at = -1;
  session.items.forEach((entry, index) => {
    if (entry.threadId === threadId && (entry.outcome === "answered" || entry.outcome === "replied")) at = index;
  });
  if (at === -1) return session;
  const items = session.items.map((entry, index) => (index === at ? { ...entry, outcome: null, actedAt: null } : entry));
  return {
    ...session,
    items,
    index: session.index >= items.length ? at : session.index,
    undo: session.undo.filter((entry) => entry.kind !== "one" || entry.index !== at),
    touchedAt: now,
  };
}

/** Go through the cards you kept unread again. */
export function requeueKept(session: Session, now: number): Session {
  const items = session.items.map((candidate) => (candidate.outcome === "kept" ? { ...candidate, outcome: null, actedAt: null } : candidate));
  const first = items.findIndex((candidate) => candidate.outcome === null);
  return { ...session, items, index: first === -1 ? items.length : first, undo: [], touchedAt: now };
}

/** Cards Mark all read may clear: updates and PRs. Anything that waits on you stays. */
export function bulkReadable(session: Session): CatchUpItem[] {
  return session.items.filter((candidate) => candidate.outcome === null && !candidate.needs);
}

export function recordBulk(session: Session, now: number): Session {
  const indices = session.items.flatMap((candidate, index) => (candidate.outcome === null && !candidate.needs ? [index] : []));
  if (indices.length === 0) return session;
  const items = session.items.map((candidate, index) => (indices.includes(index) ? { ...candidate, outcome: "done" as const, actedAt: now } : candidate));
  const stays = items[session.index]?.outcome === null;
  return {
    ...session,
    items,
    index: stays ? session.index : nextPending(items, session.index),
    undo: [...session.undo, { kind: "bulk", indices }],
    touchedAt: now,
  };
}

export type Summary = Record<Outcome, number> & { pending: number; total: number };

export function summary(session: Session): Summary {
  const counts: Summary = { done: 0, later: 0, kept: 0, answered: 0, replied: 0, snoozed: 0, archived: 0, opened: 0, elsewhere: 0, pending: 0, total: session.items.length };
  for (const entry of session.items) {
    if (entry.outcome === null) counts.pending += 1;
    else counts[entry.outcome] += 1;
  }
  return counts;
}

/** Position for the header: the current card's number among everything dealt. */
export function progress(session: Session): { at: number; of: number; handled: number } {
  const handled = session.items.filter((entry) => entry.outcome !== null).length;
  return { at: Math.min(handled + 1, session.items.length), of: session.items.length, handled };
}

// --- "since you looked" ------------------------------------------------------------

type SinceRow = {
  kind: string;
  createdAt: number;
  completedAt?: number | null;
  turnId?: string | null;
  role?: string;
  initiator?: string;
  children?: readonly SinceRow[] | null;
};
export type Since = { turns: number; yourPrompts: number; otherPrompts: number; more: boolean; firstAt: number | null };

/**
 * What happened after `since` in a page of timeline rows: agent turns, prompts
 * you sent and prompts sent for you (CI results, snooze reminders). `more`
 * means even the oldest row in the page is newer, so the counts are a floor.
 */
export function countSince(rows: readonly SinceRow[], since: number | null, hasOlder: boolean): Since {
  const after = since ?? -Infinity;
  const turns = new Set<string>();
  let replies = 0;
  let yourPrompts = 0;
  let otherPrompts = 0;
  let firstAt: number | null = null;
  const visit = (row: SinceRow) => {
    const at = Math.max(row.createdAt, row.completedAt ?? 0);
    if (at > after) {
      firstAt = firstAt === null ? row.createdAt : Math.min(firstAt, row.createdAt);
      if (row.turnId) turns.add(row.turnId);
      if (row.kind === "conversation" && row.role === "assistant") replies += 1;
      if (row.kind === "conversation" && row.role === "user") {
        if (row.initiator === "user") yourPrompts += 1;
        else otherPrompts += 1;
      }
    }
    for (const child of row.children ?? []) visit(child);
  };
  for (const row of rows) visit(row);
  const oldest = rows.reduce((min, row) => Math.min(min, row.createdAt), Infinity);
  return {
    turns: turns.size > 0 ? turns.size : replies,
    yourPrompts,
    otherPrompts,
    more: hasOlder && rows.length > 0 && oldest > after,
    firstAt,
  };
}

// --- touch -------------------------------------------------------------------------

/** A swipe far or fast enough commits: right marks read, left keeps it unread. */
export function swipeOutcome(dx: number, width: number, velocity: number): "done" | "kept" | null {
  const far = Math.abs(dx) > Math.max(48, width * 0.35);
  const fast = Math.abs(velocity) > 0.5 && Math.abs(dx) > 24 && Math.sign(velocity) === Math.sign(dx);
  if (!far && !fast) return null;
  return dx > 0 ? "done" : "kept";
}
