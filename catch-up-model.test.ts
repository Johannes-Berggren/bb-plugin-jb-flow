import assert from "node:assert/strict";
import { test } from "node:test";
import {
  answerKey,
  answerText,
  badgeFor,
  RESEND_MS,
  buildQueue,
  bulkReadable,
  confirmAnswer,
  countCard,
  countSince,
  countsOver,
  current,
  dayOf,
  deckPace,
  eligible,
  freshIds,
  laterUntil,
  nextLine,
  paceLine,
  parseSession,
  progress,
  pruneCounts,
  pruneLater,
  pullFresh,
  reconcile,
  record,
  recordBulk,
  reopenAnswer,
  requeueKept,
  resumable,
  sealAnswer,
  settle,
  splitLater,
  startSession,
  stillWorking,
  storable,
  summary,
  swipeOutcome,
  tier,
  undo,
  undoBlocked,
  upcoming,
  workingLine,
  type CatchUpFlow,
  type CatchUpThread,
} from "./catch-up-model.ts";

const NOW = 1_800_000_000_000;

function thread(id: string, overrides: Partial<CatchUpThread> = {}): CatchUpThread {
  return {
    id,
    status: "idle",
    indicator: "unread-success",
    hasPendingInteraction: false,
    isUnread: true,
    isArchived: false,
    isHidden: false,
    isPinned: false,
    queuedWork: "none",
    parentThreadId: null,
    originKind: null,
    sectionId: null,
    latestAttentionAt: NOW - 60_000,
    lastReadAt: NOW - 3_600_000,
    ...overrides,
  };
}

const flow = (overrides: Partial<CatchUpFlow> = {}): CatchUpFlow => ({
  awaiting: {},
  promised: {},
  waitingOthers: {},
  readyToGo: {},
  watching: {},
  focused: {},
  due: {},
  snoozes: {},
  snoozedSectionId: null,
  threadPrs: {},
  ...overrides,
});

const pr = (attention: string, state = "open") =>
  ({ repo: "acme/web-app", number: 7, title: "Fix", url: "https://github.com/acme/web-app/pull/7", state, attention, base: "main", head: "fix", stackedOn: null, checkedAt: NOW }) as never;

test("eligible: unread, visible, awake, top-level threads that aren't working", () => {
  const f = flow({ snoozes: { s: { until: NOW + 1, note: null, fromSectionId: null, snoozedAt: NOW } }, snoozedSectionId: "zz" });
  assert.equal(eligible(thread("a"), f), true);
  assert.equal(eligible(thread("a", { isUnread: false }), f), false);
  assert.equal(eligible(thread("a", { isArchived: true }), f), false);
  assert.equal(eligible(thread("a", { isHidden: true }), f), false);
  assert.equal(eligible(thread("s"), f), false, "snoozed by record");
  assert.equal(eligible(thread("a", { sectionId: "zz" }), f), false, "in the Snoozed section");
  assert.equal(eligible(thread("a", { status: "active" }), f), false, "still working");
  assert.equal(eligible(thread("a", { status: "active", hasPendingInteraction: true }), f), true, "working but asking you");
  assert.equal(eligible(thread("a", { status: "error", indicator: "unread-error" }), f), true);
  assert.equal(eligible(thread("a", { parentThreadId: "p" }), f), false, "a spawned child");
  assert.equal(eligible(thread("a", { parentThreadId: "p", originKind: "fork" }), f), true, "a fork you made");
});

test("tier: input, failed, your move, PR to act on, update", () => {
  const f = flow({ awaiting: { m: NOW }, threadPrs: { p: [pr("checks_failed")], q: [pr("checks_failed", "merged")] } });
  assert.equal(tier(thread("i", { indicator: "waiting-for-input" }), f), 0);
  assert.equal(tier(thread("e", { status: "error" }), f), 1);
  assert.equal(tier(thread("m"), f), 2);
  assert.equal(tier(thread("p"), f), 3);
  assert.equal(tier(thread("q"), f), 4, "a merged PR isn't one to act on");
  assert.equal(tier(thread("u"), f), 4);
});

// The deck as of NOW, like the sidebar's Now at that moment.
const at = { now: NOW };

test("buildQueue: needs-you first, then oldest first, stable on ties", () => {
  const f = flow({ awaiting: { m: NOW } });
  const queue = buildQueue(
    [
      thread("u2", { latestAttentionAt: NOW - 10 }),
      thread("u1", { latestAttentionAt: NOW - 20 }),
      thread("m", { latestAttentionAt: NOW }),
      thread("i", { hasPendingInteraction: true, latestAttentionAt: NOW }),
      thread("b", { latestAttentionAt: NOW - 20 }),
      thread("read", { isUnread: false }),
    ],
    f,
    undefined,
    at,
  );
  assert.deepEqual(queue.map((entry) => entry.thread.id), ["i", "m", "b", "u1", "u2"]);
  assert.deepEqual(queue.map((entry) => entry.needs), [true, true, false, false, false]);
  const scoped = buildQueue([thread("x"), thread("y")], f, (candidate) => candidate.id === "y", at);
  assert.deepEqual(scoped.map((entry) => entry.thread.id), ["y"]);
});

test("buildQueue: a thread that waits on you keeps its card once it's read", () => {
  const f = flow({ awaiting: { asked: NOW - 5_000, old: NOW - 90_000 }, blockers: { signin: "signIn", theirs: "external" } });
  const read = (id: string, overrides: Partial<CatchUpThread> = {}) => thread(id, { isUnread: false, indicator: "none" as never, ...overrides });
  const queue = buildQueue(
    [
      thread("update"),
      read("old", { latestAttentionAt: NOW - 90_000 }),
      read("signin", { latestAttentionAt: NOW - 80_000 }),
      read("theirs"),
      read("quiet"),
      thread("asked", { latestAttentionAt: NOW - 5_000 }),
      read("prompt", { hasPendingInteraction: true, status: "active", latestAttentionAt: NOW - 70_000 }),
    ],
    f,
    undefined,
    at,
  );
  // The new ask first, then the ones already read, longest wait first, then the update.
  assert.deepEqual(queue.map((entry) => entry.thread.id), ["asked", "old", "signin", "prompt", "update"]);
  assert.deepEqual(queue.map((entry) => entry.tier), [2, 2, 2, 0, 4]);
  assert.deepEqual(queue.map((entry) => entry.needs), [true, true, true, true, false]);
});

test("buildQueue: a subthread that waits on you gets a card; its updates don't", () => {
  const queue = buildQueue(
    [
      thread("parent", { isUnread: false }),
      thread("child", { parentThreadId: "parent", hasPendingInteraction: true, status: "active" }),
      thread("chatty", { parentThreadId: "parent" }),
      thread("asleep", { isUnread: false, sectionId: "zz" }),
      thread("under", { parentThreadId: "asleep", hasPendingInteraction: true }),
    ],
    flow({ snoozedSectionId: "zz" }),
    undefined,
    at,
  );
  assert.deepEqual(queue.map((entry) => entry.thread.id), ["child"], "a snoozed row parks what's under it");
});

test("buildQueue: pinned threads and Now being off fall back to Needs me", () => {
  const f = flow({ awaiting: { pinned: NOW - 10, b: NOW - 30, a: NOW - 20 } });
  const threads = [
    thread("pinned", { isPinned: true, isUnread: false, latestAttentionAt: NOW - 10 }),
    thread("a", { isUnread: false, latestAttentionAt: NOW - 20 }),
    thread("b", { isUnread: false, latestAttentionAt: NOW - 30 }),
    thread("focus", { isUnread: false }),
  ];
  assert.deepEqual(buildQueue(threads, f, undefined, at).map((entry) => entry.thread.id), ["b", "a", "pinned"], "Now leaves pinned rows out");
  assert.deepEqual(buildQueue(threads, f, undefined, { now: NOW, nowEnabled: false }).map((entry) => entry.thread.id), ["b", "a", "pinned"]);
  // Focus brings a thread with a go-ahead lined up into Now, and so into the deck.
  const focused = flow({ readyToGo: { focus: NOW - 5 }, focused: { focus: NOW } });
  const lined = buildQueue(threads, focused, undefined, at);
  assert.deepEqual(lined.map((entry) => entry.thread.id), ["focus"]);
  // It keeps its card like the rest of Now, but a workspace tab doesn't count a go-ahead, so the line doesn't either.
  assert.deepEqual(lined.map((entry) => [entry.needs, entry.onYou]), [[true, false]]);
  assert.deepEqual(badgeFor(lined), { count: 1, tone: "neutral", label: "1 to catch up" });
  assert.deepEqual(buildQueue(threads, focused, undefined, { now: NOW, nowEnabled: false }), []);
  // Once its date has passed, the tab counts it and so does the line.
  const overdue = flow({ ...focused, due: { focus: { at: NOW - 1, reason: "Launch", source: "you", setAt: NOW - 10 } } });
  assert.equal(badgeFor(buildQueue(threads, overdue, undefined, at))?.label, "1 to catch up · 1 waiting on you");
});

test("Later passes a card until the morning, or until the thread moves", () => {
  const f = flow({ awaiting: { a: NOW - 50, b: NOW - 40 } });
  const threads = [thread("a", { latestAttentionAt: NOW - 50 }), thread("b", { isUnread: false, latestAttentionAt: NOW - 40 }), thread("u")];
  const queue = buildQueue(threads, f, undefined, at);
  const later = { a: { until: NOW + 1_000, attentionAt: NOW - 50 }, b: { until: NOW + 1_000, attentionAt: NOW - 41 } };
  const split = splitLater(queue, later, NOW);
  // "a" is still unread for a moment after it's passed: the pass holds anyway.
  assert.deepEqual(split.waiting.map((entry) => entry.thread.id), ["a"]);
  assert.deepEqual(split.deck.map((entry) => entry.thread.id), ["b", "u"], "b moved after its pass");
  assert.deepEqual(splitLater(queue, later, NOW + 1_000).waiting, [], "the pass ran out");
  assert.equal(pruneLater(later, NOW), later);
  assert.deepEqual(pruneLater({ ...later, gone: { until: NOW, attentionAt: 0 } }, NOW), later);
  const evening = new Date(2026, 4, 4, 21, 30).getTime();
  assert.equal(laterUntil(evening), new Date(2026, 4, 5, 8).getTime());
  const small = new Date(2026, 4, 5, 2, 0).getTime();
  assert.equal(laterUntil(small), new Date(2026, 4, 5, 8).getTime(), "in the small hours it's this morning");
  const early = new Date(2026, 4, 5, 6, 30).getTime();
  assert.equal(laterUntil(early), new Date(2026, 4, 6, 8).getTime(), "less than four hours away is too soon");
});

test("a card passed until later comes back when its pass ends, not before", () => {
  const f = flow({ awaiting: { a: NOW - 50 } });
  const threads = [thread("a", { isUnread: false, latestAttentionAt: NOW - 50 }), thread("u")];
  const queue = buildQueue(threads, f, undefined, at);
  let session = startSession(queue, null, NOW);
  assert.deepEqual(session.items.map((entry) => [entry.threadId, entry.needs, entry.unread]), [["a", true, false], ["u", false, true]]);
  session = record(session, "later", NOW + 1);
  const later = { a: { until: NOW + 1_000, attentionAt: NOW - 50 } };
  assert.deepEqual(freshIds(session, splitLater(queue, later, NOW + 2).deck), []);
  assert.deepEqual(freshIds(session, splitLater(queue, {}, NOW + 2).deck), ["a"], "Go through them ends the pass");
  session = pullFresh(session, queue, NOW + 3);
  assert.deepEqual(session.items.map((entry) => entry.threadId), ["a", "u", "a"]);
  assert.equal(summary(session).later, 1);
});

test("settle leaves a read thread's card while it still waits on you", () => {
  const session = deal(["a", "b", "c"]);
  const live = new Map([
    ["a", thread("a")],
    ["b", thread("b", { isUnread: false })],
    ["c", thread("c", { isUnread: false, sectionId: "zz" })],
  ]);
  const f = flow({ snoozedSectionId: "zz" });
  assert.equal(settle(session, live, f, NOW + 1, new Set(), new Set(["b", "c"])), session, "a deadline can keep a snoozed thread in Now");
  assert.deepEqual(settle(session, live, f, NOW + 1, new Set(), new Set(["b"])).items.map((entry) => entry.outcome), [null, null, "elsewhere"]);
});

test("stillWorking counts unread threads that will join when they finish", () => {
  assert.equal(stillWorking([thread("a", { status: "active" }), thread("b"), thread("c", { status: "active", hasPendingInteraction: true })], flow()), 1);
});

test("stillWorking counts threads you handled here that are running again", () => {
  let session = startSession(buildQueue([thread("a"), thread("b"), thread("c"), thread("d")], flow()), null, NOW);
  session = record(session, "replied", NOW + 1);
  session = record(session, "done", NOW + 2);
  session = record(session, "archived", NOW + 3);
  const running = (id: string) => thread(id, { status: "active", isUnread: false });
  const live = [running("a"), running("b"), running("c"), running("d"), running("other")];
  assert.equal(stillWorking(live, flow()), 0, "read and running: not on its own");
  assert.equal(stillWorking(live, flow(), () => true, session), 2, "replied and done come back; archived, pending and unknown don't");
  assert.equal(stillWorking(live, flow({ snoozes: { a: {} as never } }), () => true, session), 1, "a snoozed one stays away");
});

test("workingLine names what is still on its way", () => {
  assert.equal(workingLine([]), "");
  assert.equal(workingLine(["Deploy the worker"]), "“Deploy the worker” is still working; it shows up here when it finishes.");
  assert.equal(workingLine(["A", "B"]), "“A” and “B” are still working; they show up here when they finish.");
  assert.equal(workingLine(["A", "B", "C", "D"]), "“A”, “B” and 2 more are still working; they show up here when they finish.");
});

test("badgeFor: count, tone and label", () => {
  assert.equal(badgeFor([]), null);
  const updates = buildQueue([thread("a"), thread("b")], flow(), undefined, at);
  assert.deepEqual(badgeFor(updates), { count: 2, tone: "neutral", label: "2 to catch up" });
  const mine = buildQueue([thread("a"), thread("m", { isUnread: false })], flow({ awaiting: { m: NOW } }), undefined, at);
  assert.deepEqual(badgeFor(mine), { count: 2, tone: "warning", label: "2 to catch up · 1 waiting on you" });
  const urgent = buildQueue([thread("e", { status: "error" })], flow(), undefined, at);
  assert.equal(badgeFor(urgent)?.tone, "critical");
});

const deal = (ids: string[], f = flow()) =>
  startSession(buildQueue(ids.map((id, index) => thread(id, { latestAttentionAt: NOW - 1000 + index })), f), null, NOW);

test("record moves on and skips handled cards; undo brings a card back", () => {
  let session = deal(["a", "b", "c"]);
  assert.equal(current(session)?.threadId, "a");
  session = record(session, "done", NOW + 1);
  assert.equal(current(session)?.threadId, "b");
  session = record(session, "kept", NOW + 2);
  session = record(session, "done", NOW + 3);
  assert.equal(current(session), null, "everything handled");
  assert.deepEqual(progress(session), { at: 3, of: 3, handled: 3 });
  const back = undo(session, NOW + 4)!;
  assert.equal(back.entry.kind, "one");
  assert.equal(current(back.session)?.threadId, "c");
  assert.equal(current(back.session)?.outcome, null);
  const twice = undo(back.session, NOW + 5)!;
  assert.equal(current(twice.session)?.threadId, "b");
});

test("a sent reply is an undo barrier", () => {
  let session = deal(["a", "b"]);
  session = record(session, "replied", NOW + 1);
  assert.equal(undoBlocked(session), true);
  assert.equal(undo(session, NOW + 2), null);
});

test("the card's Next line: the question, its options when the question only names them, else the report", () => {
  const options = [
    { n: 1, text: "Run it on staging · takes 20 minutes", recommended: false },
    { n: 2, text: "Add a dashboard", recommended: false },
  ];
  assert.equal(nextLine({ title: "Decision needed: which rollout?", options }, "Pick one."), "Decision needed: which rollout?");
  assert.equal(nextLine({ title: "Ship it?", options }, ""), "Ship it?");
  assert.equal(nextLine({ title: "Path forward: staging", options }, ""), "Path forward: staging");
  for (const title of ["Next steps", "Options:", ""]) {
    assert.equal(nextLine({ title, options }, "Reply go for both."), "1 Run it on staging · 2 Add a dashboard", `"${title}" says nothing by itself`);
  }
  assert.equal(nextLine(null, "Wait for the review."), "Wait for the review.");
  assert.equal(nextLine(null, ""), "");
});

test("answer keys: a number for that option, G for every step of a go-list", () => {
  assert.deepEqual(["1", "9", "g", "G", "0", "a", "10"].map(answerKey), [1, 9, "go", "go", null, null, null]);
  const options = [1, 2, 3].map((n) => ({ n, text: `Option ${n}`, recommended: n === 1 }));
  assert.equal(answerText({ mode: "choice", options }, 2), "2");
  assert.equal(answerText({ mode: "choice", options }, 4), null, "no such option");
  assert.equal(answerText({ mode: "choice", options }, "go"), null, "a decision has no go");
  assert.equal(answerText({ mode: "multi", options }, 3), null, "several can go together: not one key's answer");
  assert.equal(answerText({ mode: "go", options }, "go"), "go");
  assert.equal(answerText({ mode: "go", options }, 2), "go 2", "only that step");
  assert.equal(answerText({ mode: "go", options: options.slice(0, 1) }, 1), "go", "the one step is all of them");
  assert.equal(answerText({ mode: "go", options: [] }, "go"), null);
});

test("an answer can be taken back until it's sent, and comes round again when it isn't", () => {
  const dealt = deal(["a", "b", "c"]);
  const answered = record(dealt, "answered", NOW + 1);
  assert.equal(current(answered)?.threadId, "b");
  assert.equal(undoBlocked(answered), false, "still inside the undo window");
  assert.equal(current(undo(answered, NOW + 2)!.session)?.threadId, "a");
  // Sent: the card counts as replied and undo stops there.
  const sent = sealAnswer(answered, "a");
  assert.equal(sent.items[0]!.outcome, "replied");
  assert.equal(undoBlocked(sent), true);
  assert.equal(sealAnswer(sent, "a"), sent, "nothing left to seal");
  assert.equal(summary(answered).answered, 1);
  // Not sent after all: pending again without an undo entry, and it comes round after the rest.
  const later = record(answered, "done", NOW + 3);
  const reopened = reopenAnswer(later, "a", NOW + 4);
  assert.equal(reopened.items[0]!.outcome, null);
  assert.deepEqual(reopened.undo, [{ kind: "one", index: 1, outcome: "done" }]);
  assert.equal(current(reopened)?.threadId, "c");
  assert.equal(current(record(reopened, "done", NOW + 5))?.threadId, "a");
  // From the end screen it takes the screen; a failed send reopens a sealed card too.
  const finished = record(record(sent, "done", NOW + 6), "done", NOW + 7);
  assert.equal(current(finished), null);
  assert.equal(current(reopenAnswer(finished, "a", NOW + 8))?.threadId, "a");
  assert.equal(reopenAnswer(dealt, "a", NOW), dealt, "nothing was answered");
});

test("upcoming lists the next pending cards", () => {
  let session = deal(["a", "b", "c", "d"]);
  session = record(session, "done", NOW + 1);
  assert.deepEqual(upcoming(session, 2).map((entry) => entry.threadId), ["c", "d"]);
});

test("settle skips cards read elsewhere but keeps the one on screen", () => {
  const session = deal(["a", "b", "c"]);
  const live = new Map([
    ["a", thread("a", { isUnread: false })],
    ["b", thread("b", { isUnread: false })],
    ["c", thread("c")],
  ]);
  const settled = settle(session, live, flow(), NOW + 1);
  assert.equal(current(settled)?.threadId, "a", "the card you're reading stays");
  assert.equal(settled.items[1]!.outcome, "elsewhere");
  assert.equal(settled.items[2]!.outcome, null);
  assert.equal(settle(settled, live, flow(), NOW + 2), settled, "unchanged returns the same session");
  assert.equal(settle(session, live, flow(), NOW + 1, new Set(["b"])).items[1]!.outcome, null, "an undo in flight");
  const moved = record(settled, "done", NOW + 3);
  assert.equal(current(moved)?.threadId, "c");
});

test("freshIds and pullFresh deal new arrivals at the end without reordering", () => {
  let session = deal(["a", "b"]);
  session = record(session, "done", NOW + 10);
  const later = buildQueue(
    [
      thread("a", { latestAttentionAt: NOW + 20 }),
      thread("b", { latestAttentionAt: NOW - 999 }),
      thread("n", { latestAttentionAt: NOW + 5 }),
    ],
    flow(),
  );
  assert.deepEqual(freshIds(session, later), ["n", "a"], "pending b isn't new");
  session = pullFresh(session, later, NOW + 30);
  assert.deepEqual(session.items.map((entry) => entry.threadId), ["a", "b", "n", "a"]);
  assert.equal(current(session)?.threadId, "b", "still on the card you were on");
  assert.deepEqual(freshIds(session, later), []);
});

test("pullFresh at the end of the deck puts the first arrival on screen, and undo still works", () => {
  let session = deal(["a"]);
  session = record(session, "done", NOW + 10);
  assert.equal(current(session), null, "the end");
  const later = buildQueue([thread("a", { isUnread: false }), thread("n", { latestAttentionAt: NOW + 20 })], flow());
  session = pullFresh(session, later, NOW + 30);
  assert.equal(current(session)?.threadId, "n");
  assert.deepEqual(progress(session), { at: 2, of: 2, handled: 1 });
  const back = undo(session, NOW + 40);
  assert.equal(current(back!.session)?.threadId, "a", "undo returns to the card before the arrival");
  assert.deepEqual(back!.session.items.map((entry) => entry.outcome), [null, null]);
  const empty = pullFresh(startSession([], null, NOW), later, NOW + 30);
  assert.equal(current(empty)?.threadId, "n", "an empty deck starts with what turns up");
});

test("kept cards come back with requeueKept, not as new", () => {
  let session = deal(["a", "b"]);
  session = record(session, "kept", NOW + 1);
  session = record(session, "done", NOW + 2);
  const queue = buildQueue([thread("a", { latestAttentionAt: NOW + 50 })], flow());
  assert.deepEqual(freshIds(session, queue), []);
  session = requeueKept(session, NOW + 3);
  assert.equal(current(session)?.threadId, "a");
});

test("Mark all read clears updates only and undoes in one step", () => {
  let session = startSession(
    buildQueue([thread("i", { hasPendingInteraction: true }), thread("u1"), thread("u2", { latestAttentionAt: NOW })], flow()),
    null,
    NOW,
  );
  assert.deepEqual(bulkReadable(session).map((entry) => entry.threadId), ["u1", "u2"]);
  session = recordBulk(session, NOW + 1);
  assert.equal(current(session)?.threadId, "i");
  assert.deepEqual(summary(session), { done: 2, later: 0, kept: 0, answered: 0, replied: 0, snoozed: 0, archived: 0, opened: 0, elsewhere: 0, pending: 1, total: 3 });
  const back = undo(session, NOW + 2)!;
  assert.equal(back.entry.kind, "bulk");
  assert.equal(summary(back.session).pending, 3);
});

test("resumable within the window, for the same scope, with cards left", () => {
  const session = deal(["a"]);
  assert.equal(resumable(session, null, NOW + 60_000), true);
  assert.equal(resumable(session, "ws1", NOW + 60_000), false);
  assert.equal(resumable(session, null, NOW + 16 * 60_000), false);
  assert.equal(resumable(record(session, "done", NOW), null, NOW + 1), false);
  assert.equal(resumable(null, null, NOW), false);
});

test("a stored session keeps the cards and your place, not undo", () => {
  let session = deal(["a", "b", "c"]);
  session = record(session, "done", NOW + 1, 4_000);
  session = record(session, "answered", NOW + 2, 6_000);
  const kept = parseSession(JSON.parse(JSON.stringify(storable(session))))!;
  assert.deepEqual(kept.items, session.items);
  assert.equal(current(kept)?.threadId, "c", "the card on screen stays");
  assert.deepEqual(kept.undo, []);
  assert.equal(kept.scope, null);
  // An answer still inside its undo window was never sent: its card is to handle again.
  const back = reconcile(kept, new Map(), new Set(), NOW + 10);
  assert.deepEqual(back.session.items.map((entry) => entry.outcome), ["done", null, null]);
  assert.deepEqual(back.reopened.map((entry) => [entry.threadId, entry.outcome, entry.ms]), [["b", "answered", 6_000]]);
  assert.equal(current(back.session)?.threadId, "c");
  // At the end of the deck, that card takes the screen again.
  const ended = parseSession(JSON.parse(JSON.stringify(storable(record(session, "done", NOW + 3, 1_000)))))!;
  assert.equal(current(ended), null);
  assert.equal(current(reconcile(ended, new Map(), new Set(), NOW + 10).session)?.threadId, "b");
  // A session stored before time was kept per card still reads.
  const older = { ...storable(session), items: storable(session).items.map(({ ms: _ms, ...entry }) => entry) };
  assert.equal(parseSession(JSON.parse(JSON.stringify(older)))!.items[0]!.ms, null);
});

test("parseSession turns down what isn't a session", () => {
  const stored = JSON.parse(JSON.stringify(deal(["a"])));
  assert.equal(parseSession(null), null);
  assert.equal(parseSession("[]"), null);
  assert.equal(parseSession({ ...stored, items: "a" }), null);
  assert.equal(parseSession({ ...stored, scope: 4 }), null);
  assert.equal(parseSession({ ...stored, items: [{ ...stored.items[0], outcome: "lost" }] }), null);
  assert.equal(parseSession({ ...stored, items: [{ ...stored.items[0], tier: 9 }] }), null);
  assert.equal(parseSession({ ...stored, index: 40 })!.index, 0, "a stray index falls back to the first card to handle");
});

test("reconcile: an archive or a reply a reload cut short comes back as a card", () => {
  let session = deal(["a", "b", "c", "d"]);
  session = record(session, "archived", NOW + 1);
  session = record(session, "replied", NOW + 2);
  session = record(session, "replied", NOW + 3);
  const live = new Map([
    ["a", thread("a")],
    ["b", thread("b", { latestAttentionAt: NOW })],
    ["c", thread("c", { status: "active" })],
    ["d", thread("d")],
  ]);
  const back = reconcile(session, live, new Set(["b", "c"]), NOW + 10);
  assert.deepEqual(back.session.items.map((entry) => entry.outcome), [null, null, "replied", null], "a is still there, b still waits with nothing new, c is working");
  assert.deepEqual(back.reopened.map((entry) => entry.outcome), ["archived", "replied"]);
  assert.equal(current(back.session)?.threadId, "d", "the card on screen stays");
  // Archived for real, and a reply the thread has answered: nothing to bring back.
  const settled = new Map([["a", thread("a", { isArchived: true })], ["b", thread("b", { latestAttentionAt: NOW + 60_000 })], ["c", thread("c")]]);
  assert.deepEqual(reconcile(session, settled, new Set(["b"]), NOW + 10), { session, reopened: [], resend: [] });
  assert.equal(reconcile(session, new Map(), new Set(), NOW + 10).session, session, "a thread that's gone stays handled");
});

test("reconcile: an answer a reload cut short is sent while it is recent, and asked for again after that", () => {
  let session = deal(["a", "b", "c", "d"]);
  // a: still inside its undo window. b and c: sealed as the page left, so whether they went out is unknown.
  session = record(session, "answered", NOW + 1, 2_000, "1");
  session = sealAnswer(record(session, "answered", NOW + 2, 3_000, "go"), "b");
  session = sealAnswer(record(session, "answered", NOW + 3, 4_000, "2"), "c");
  const stored = parseSession(JSON.parse(JSON.stringify(storable(session))))!;
  assert.deepEqual(stored.items.map((entry) => [entry.outcome, entry.reply]), [["answered", "1"], ["replied", "go"], ["replied", "2"], [null, null]]);
  // a and b still wait with nothing new; c is working, so its reply did leave.
  const live = new Map([["a", thread("a")], ["b", thread("b")], ["c", thread("c", { status: "active" })], ["d", thread("d")]]);
  const waiting = new Set(["a", "b", "c"]);
  const soon = reconcile(stored, live, waiting, NOW + 5_000);
  assert.deepEqual(soon.resend, [{ threadId: "a", text: "1", actedAt: NOW + 1 }, { threadId: "b", text: "go", actedAt: NOW + 2 }]);
  assert.deepEqual(soon.reopened, []);
  assert.deepEqual(soon.session.items.map((entry) => [entry.outcome, entry.reply]), [["replied", "1"], ["replied", "go"], ["replied", null], [null, null]]);
  assert.equal(current(soon.session)?.threadId, "d", "the card on screen stays");
  // Sent: nothing is owed any more, so another reload sends nothing.
  const sent = confirmAnswer(confirmAnswer(soon.session, "a"), "b");
  assert.deepEqual(sent.items.map((entry) => entry.reply), [null, null, null, null]);
  assert.equal(confirmAnswer(sent, "a"), sent);
  const busy = new Map([...live, ["a", thread("a", { status: "active" })], ["b", thread("b", { latestAttentionAt: NOW + 4_000 })]]);
  assert.deepEqual(reconcile(sent, busy, waiting, NOW + 6_000).resend, []);
  // Too long ago to send unasked: the cards come back instead.
  const late = reconcile(stored, live, waiting, NOW + RESEND_MS + 5_000);
  assert.deepEqual(late.resend, []);
  assert.deepEqual(late.reopened.map((entry) => [entry.threadId, entry.outcome, entry.ms]), [["a", "answered", 2_000], ["b", "replied", 3_000]]);
  assert.deepEqual(late.session.items.map((entry) => [entry.outcome, entry.reply]), [[null, null], [null, null], ["replied", null], [null, null]]);
  // A thread that moved on before its answer left its undo window was never answered.
  const moved = reconcile(stored, new Map([...live, ["a", thread("a", { latestAttentionAt: NOW + 4_000 })]]), waiting, NOW + 5_000);
  assert.deepEqual(moved.resend.map((entry) => entry.threadId), ["b"]);
  assert.deepEqual(moved.reopened.map((entry) => entry.threadId), ["a"]);
  // Undo and a failed send drop the answer with the card's outcome.
  assert.equal(undo(record(deal(["a"]), "answered", NOW + 1, null, "1"), NOW + 2)!.session.items[0]!.reply, null);
  assert.equal(reopenAnswer(session, "b", NOW + 9).items[1]!.reply, null);
  assert.equal(parseSession({ ...JSON.parse(JSON.stringify(stored)), items: [{ ...stored.items[0], reply: 4 }] }), null);
});

test("counts: cards a day by outcome, with the time capped and undo taking one back", () => {
  let counts = countCard({}, NOW, "done", 8_000);
  counts = countCard(counts, NOW, "answered", 4_000);
  counts = countCard(counts, NOW, "done", null, 3);
  counts = countCard(counts, NOW, "elsewhere", 2_000);
  counts = countCard(counts, NOW, "kept", 20 * 60_000);
  const day = dayOf(NOW);
  assert.deepEqual(counts[day], { cards: 3, ms: 8_000 + 4_000 + 5 * 60_000, outcomes: { done: 4, answered: 1, kept: 1 } });
  counts = countCard(counts, NOW, "kept", 20 * 60_000, -1);
  counts = countCard(counts, NOW, "done", null, -3);
  assert.deepEqual(counts[day], { cards: 2, ms: 12_000, outcomes: { done: 1, answered: 1, kept: 0 } });
  // The week adds up its days; three months back is dropped.
  const DAY = 86_400_000;
  counts = countCard(counts, NOW - 6 * DAY, "later", 3_000);
  counts = countCard(counts, NOW - 8 * DAY, "done", 50_000);
  counts = countCard(counts, NOW - 120 * DAY, "done", 1_000);
  assert.deepEqual(countsOver(counts, NOW, 7), { cards: 3, ms: 15_000, outcomes: { done: 1, answered: 1, kept: 0, later: 1 } });
  const pruned = pruneCounts(counts, NOW);
  assert.deepEqual(Object.keys(pruned).sort(), [dayOf(NOW - 8 * DAY), dayOf(NOW - 6 * DAY), day].sort());
  assert.equal(pruneCounts(pruned, NOW), pruned);
});

test("the pace line: this deck, and the week once it holds more", () => {
  let session = deal(["a", "b", "c", "d"]);
  session = record(session, "done", NOW + 1, 30_000);
  session = record(session, "answered", NOW + 2, 8_400);
  session = record(session, "elsewhere", NOW + 3);
  assert.deepEqual(deckPace(session), { cards: 2, ms: 38_400 });
  assert.equal(paceLine(deckPace(session), { cards: 2, ms: 38_400 }), "2 cards in 38 s");
  assert.equal(paceLine(deckPace(session), { cards: 41, ms: 41 * 11_000 }), "2 cards in 38 s · Last 7 days: 41 cards, 11 s a card");
  assert.equal(paceLine({ cards: 1, ms: 75_000 }, { cards: 1, ms: 75_000 }), "1 card in 1 min 15 s");
  assert.equal(paceLine({ cards: 0, ms: 0 }, { cards: 0, ms: 0 }), null);
  assert.equal(paceLine({ cards: 0, ms: 0 }, { cards: 12, ms: 12 * 120_000 }), "Last 7 days: 12 cards, 2 min a card");
  // Undo forgets how long the card took.
  assert.deepEqual(deckPace(undo(record(deal(["a"]), "done", NOW, 5_000), NOW)!.session), { cards: 0, ms: 0 });
});

test("countSince counts turns and prompts after your last read", () => {
  const rows = [
    { kind: "conversation", role: "user", initiator: "user", createdAt: 100, turnId: "t1" },
    { kind: "turn", turnId: "t1", createdAt: 100, completedAt: 150, children: null },
    { kind: "conversation", role: "user", initiator: "user", createdAt: 200, turnId: "t2" },
    { kind: "turn", turnId: "t2", createdAt: 200, completedAt: 250, children: null },
    { kind: "conversation", role: "user", initiator: "agent", createdAt: 300, turnId: "t3" },
    { kind: "turn", turnId: "t3", createdAt: 300, completedAt: 350, children: null },
  ];
  assert.deepEqual(countSince(rows, 160, false), { turns: 2, yourPrompts: 1, otherPrompts: 1, more: false, firstAt: 200 });
  assert.deepEqual(countSince(rows, 120, false).turns, 3, "a turn that finished after you looked counts");
  assert.equal(countSince(rows, 50, true).more, true, "older rows exist and all of these are newer");
  assert.equal(countSince(rows, 160, true).more, false);
  assert.equal(countSince(rows, null, false).turns, 3);
  assert.deepEqual(countSince(rows, 400, false), { turns: 0, yourPrompts: 0, otherPrompts: 0, more: false, firstAt: null });
});

test("countSince falls back to assistant replies without turn ids, and walks children", () => {
  const rows = [
    { kind: "conversation", role: "assistant", createdAt: 10 },
    { kind: "conversation", role: "assistant", createdAt: 20 },
    { kind: "turn", createdAt: 30, children: [{ kind: "conversation", role: "user", initiator: "system", createdAt: 30 }] },
  ];
  assert.deepEqual(countSince(rows, 5, false), { turns: 2, yourPrompts: 0, otherPrompts: 1, more: false, firstAt: 10 });
});

test("swipeOutcome needs distance or speed in the swipe's direction", () => {
  assert.equal(swipeOutcome(200, 400, 0), "done");
  assert.equal(swipeOutcome(-200, 400, 0), "kept");
  assert.equal(swipeOutcome(60, 400, 0.1), null);
  assert.equal(swipeOutcome(60, 400, 0.9), "done");
  assert.equal(swipeOutcome(60, 400, -0.9), null, "flicked back");
  assert.equal(swipeOutcome(10, 400, 2), null, "a tap");
});
