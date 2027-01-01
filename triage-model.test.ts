import assert from "node:assert/strict";
import { test } from "node:test";
import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import type { FlowState } from "./server";
import type { Lane } from "./lanes";
import { triageForest, triageGroups, triageQueue, triageReason, triageSets, type BranchPrState, type TriageFilter } from "./triage-model.ts";

const NOW = Date.UTC(2026, 0, 15, 12);
const HOUR = 3_600_000;

function thread(id: string, overrides: Partial<PluginSidebarThread> = {}): PluginSidebarThread {
  return {
    id,
    title: id,
    displayTitle: id,
    titleFallback: null,
    projectId: "web-app",
    parentThreadId: null,
    lifecycleOwnerThreadId: null,
    parentNotifications: "auto",
    sourceThreadId: null,
    sectionId: null,
    originKind: null,
    originPluginId: null,
    providerId: "codex",
    status: "idle",
    runtimeStatus: "idle",
    queuedWork: "none",
    hasPendingInteraction: false,
    activity: { workflows: 0, backgroundAgents: 0, backgroundCommands: 0, planMode: 0 },
    indicator: "none",
    indicatorLabel: null,
    isUnread: false,
    isPinned: false,
    pinnedAt: null,
    pinSortKey: null,
    isArchived: false,
    archivedAt: null,
    href: `/threads/${id}`,
    isHidden: false,
    environment: null,
    host: null,
    createdAt: NOW - 48 * HOUR,
    // Quiet for a day: past Done's two hours.
    updatedAt: NOW - 24 * HOUR,
    lastReadAt: NOW - 24 * HOUR,
    latestAttentionAt: NOW - 24 * HOUR,
    ...overrides,
  } as PluginSidebarThread;
}

const withBranch = (id: string, overrides: Partial<PluginSidebarThread> = {}) =>
  thread(id, {
    environment: { id: `env-${id}`, name: null, branchName: `feat/${id}`, path: `/work/${id}`, isWorktree: true, providerId: null, workspaceDisplayKind: null },
    ...overrides,
  } as Partial<PluginSidebarThread>);

const baseState: FlowState = {
  projectShortNames: {},
  stripProjectPrefixes: [],
  awaiting: {},
  promised: {},
  waitingOthers: {},
  readyToGo: {},
  sectionOrder: [],
  machines: { hosts: [], threadHosts: {}, environmentHosts: {}, localHostId: null },
  laneSections: {},
  sectionProjects: {},
  threadPrs: {},
  running: {},
  watching: {},
  snoozedSectionId: null,
  snoozes: {},
  tags: {},
  focused: {},
  due: {},
};

type Pr = FlowState["threadPrs"][string][number];
const pr = (number: number, state: Pr["state"], attention: Pr["attention"]): Pr => ({
  repo: "acme/web-app",
  number,
  title: `PR ${number}`,
  url: `https://github.com/acme/web-app/pull/${number}`,
  state,
  attention,
  base: "main",
  head: `feature-${number}`,
  stackedOn: null,
  checkedAt: NOW,
});

const LANES: Lane[] = [
  { id: "priority", title: "Priority", sectionId: "sec-priority", key: "1" },
  { id: "active", title: "Active", sectionId: null, key: "2" },
  { id: "waiting", title: "Waiting", sectionId: "sec-waiting", key: "3" },
];
const sectionKey = (id: string | null) => id ?? "active";

function model(
  threads: PluginSidebarThread[],
  {
    state: overrides = {},
    nowEnabled = true,
    smart = null,
    branchPr,
  }: { state?: Partial<FlowState>; nowEnabled?: boolean; smart?: TriageFilter | null; branchPr?: (thread: PluginSidebarThread) => BranchPrState | null | undefined } = {},
) {
  const state = { ...baseState, ...overrides };
  const forest = triageForest(threads, false);
  const queue = triageQueue(forest, state, { nowEnabled, activeThreadId: null, now: NOW });
  const sets = triageSets({ forest, state, activeThreadId: null, branchPr, now: NOW });
  const result = triageGroups({
    forest,
    queue,
    sets,
    state,
    lanes: LANES,
    otherSections: [{ id: "sec-research", name: "Research" }],
    sectionKeys: ["sec-priority", "active", "sec-waiting", "sec-research"],
    sectionKey,
    createdOrder: false,
    groupByProject: false,
    projectName: () => undefined,
    smart,
    tagFilter: null,
    group: "triage",
  });
  const group = (id: string) => result.groups.find((candidate) => candidate.id === id)?.threads.map((row) => row.id);
  return { ...result, sets, queue, state, group };
}

const confirmed = (...ids: string[]) => Object.fromEntries(ids.map((id) => [id, { hash: "confirmed", at: NOW, complete: true }]));

test("a read reply alone cannot prove completion", () => {
  assert.deepEqual(model([thread("ambiguous")]).group("done"), []);
});

test("merged PRs explain why a thread without a final handoff stays Open", () => {
  const t = thread("merged");
  const state = {
    replies: { merged: { hash: "reply", at: NOW, complete: false } },
    threadPrs: { merged: [pr(1, "merged", "merged")] },
  };
  const { group, sets } = model([t], { state });
  assert.deepEqual(group("lane:active"), ["merged"]);
  assert.equal(sets.assess(t).reason, "PR merged · completion unconfirmed");
  assert.equal(model([t], { state: { ...state, awaiting: { merged: NOW } } }).sets.assess(t).kind, "reply");
  assert.equal(model([t], { state: { ...state, threadPrs: {} } }).sets.assess(t).reason, "No clear next step");
});

test("completion without a PR still needs to be read", () => {
  const { group } = model([thread("read"), thread("unread", { isUnread: true })], { state: { replies: confirmed("read", "unread") } });
  assert.deepEqual(group("done"), ["read"]);
  // Unread: it stays in Active, bold, until you've looked.
  assert.deepEqual(group("lane:active"), ["unread"]);
});

test("a thread with PRs is done only when every one is merged or closed", () => {
  const { group } = model([thread("merged"), thread("open"), thread("closed")], {
    state: { replies: confirmed("merged", "open", "closed"), threadPrs: { merged: [pr(1, "merged", "merged")], open: [pr(2, "open", "review_requested")], closed: [pr(3, "closed", "closed")] } },
  });
  assert.deepEqual(group("done"), ["merged", "closed"]);
});

test("an open branch PR keeps a thread out of Done, and so does one still loading", () => {
  const branches: Record<string, BranchPrState | null | undefined> = {
    "has-open": { url: "https://github.com/acme/web-app/pull/9", state: "open" },
    "has-merged": { url: "https://github.com/acme/web-app/pull/8", state: "merged" },
    "has-none": null,
    loading: undefined,
  };
  const { group } = model(
    Object.keys(branches).map((id) => withBranch(id)),
    { state: { replies: confirmed(...Object.keys(branches)) }, branchPr: (thread) => branches[thread.id] },
  );
  assert.deepEqual(group("done"), ["has-merged", "has-none"]);
});

test("a branch PR that looks open can't undo a merge the tracker saw", () => {
  const merged = pr(4, "merged", "merged");
  const { group } = model([withBranch("stale")], {
    state: { replies: confirmed("stale"), threadPrs: { stale: [merged] } },
    branchPr: () => ({ url: merged.url.toUpperCase(), state: "open" }),
  });
  assert.deepEqual(group("done"), ["stale"]);
});

test("a row is done only when everything under it is", () => {
  const { group } = model([thread("parent"), thread("child", { parentThreadId: "parent", isUnread: true })]);
  assert.equal(group("done")?.includes("parent"), false);
});

test("filed, quiet or recent threads don't count as done", () => {
  const { group } = model([
    thread("filed", { sectionId: "sec-research" }),
    thread("recent", { updatedAt: NOW - HOUR, latestAttentionAt: NOW - HOUR }),
    thread("watched"),
  ], { state: { watching: { watched: { kind: "ci", label: "CI" } } } });
  assert.deepEqual(group("done"), []);
});

test("the smart sets", () => {
  const { sets, state } = model([]);
  void state;
  const check = (id: keyof typeof sets.sets, subject: PluginSidebarThread, overrides: Partial<FlowState>) => {
    const { sets: withState } = model([subject], { state: overrides });
    return withState.sets[id](subject);
  };
  assert.equal(check("stalled", thread("s"), { promised: { s: NOW - 3 * HOUR } }), true);
  assert.equal(check("stalled", thread("s", { updatedAt: NOW - 10 * 60_000, latestAttentionAt: NOW - 10 * 60_000 }), { promised: { s: NOW } }), false);
  assert.equal(check("yourMove", thread("y"), { awaiting: { y: NOW - HOUR } }), true);
  assert.equal(check("readyToGo", thread("r"), { readyToGo: { r: NOW - HOUR } }), true);
  assert.equal(check("prAction", thread("p"), { threadPrs: { p: [pr(5, "open", "checks_failed")] } }), true);
  assert.equal(check("readyToMerge", thread("m"), { threadPrs: { m: [pr(6, "open", "ready_to_merge")] } }), true);
  assert.equal(check("autopilot", thread("a"), { watching: { a: { kind: "ci", label: "CI" } } }), true);
  assert.equal(sets.sets.running(thread("busy", { status: "active" })), true);
});

test("Waiting takes unfiled threads that wait on others, or whose open PRs all wait on review", () => {
  const { group } = model([thread("told-us"), thread("in-review"), thread("half-reviewed"), thread("released"), thread("mine", { updatedAt: NOW - HOUR, latestAttentionAt: NOW - HOUR })], {
    state: {
      waitingOthers: { "told-us": NOW - HOUR, released: NOW - HOUR },
      threadPrs: {
        "in-review": [pr(7, "open", "review_requested")],
        "half-reviewed": [pr(8, "open", "review_requested"), pr(9, "open", "checks_pending")],
        released: [pr(10, "merged", "merged")],
      },
    },
  });
  assert.deepEqual(group("lane:waiting"), ["told-us", "in-review", "half-reviewed", "released"]);
  assert.deepEqual(group("lane:active"), ["mine"]);
  // Merging the PR cannot cancel an external wait.
  assert.deepEqual(group("done"), []);
});

test("group order with Now on: Pinned, Now, Moving, Stalled, lanes, your sections, Done, Snoozed", () => {
  const { groups } = model([
    thread("pinned", { isPinned: true, pinnedAt: NOW }),
    thread("asks", { hasPendingInteraction: true }),
    thread("promised"),
    thread("filed", { sectionId: "sec-research" }),
  ], { state: { promised: { promised: NOW - 3 * HOUR } } });
  assert.deepEqual(
    groups.map((group) => group.id),
    ["pinned", "now", "moving", "stalled", "lane:priority", "lane:active", "lane:waiting", "section:sec-research", "done", "snoozed"],
  );
  assert.equal(groups.find((group) => group.id === "lane:priority")?.firstUserGroup, true);
  assert.equal(groups.find((group) => group.id === "stalled")?.action, "nudge-all");
  // Now offers its threads as Catch up cards; an empty Moving has nothing to offer.
  assert.equal(groups.find((group) => group.id === "now")?.action, "catch-up");
  assert.equal(groups.find((group) => group.id === "moving")?.action, undefined);
});

test("an empty Now has no Catch up to offer", () => {
  const { groups } = model([thread("quiet")]);
  assert.equal(groups.find((group) => group.id === "now")?.action, undefined);
});

test("with Now off, Needs me takes Now's place and counts subthreads", () => {
  const { groups, group } = model([thread("parent"), thread("child", { parentThreadId: "parent", hasPendingInteraction: true })], { nowEnabled: false });
  assert.deepEqual(groups.slice(0, 1).map((entry) => entry.id), ["needs-me"]);
  assert.deepEqual(group("needs-me"), ["parent"]);
  assert.equal(groups[0]!.count, 1);
  assert.equal(groups[0]!.action, "catch-up");
});

test("the Done filter lists rows and offers Archive all", () => {
  const { groups, smartCounts } = model([thread("read"), thread("unread", { isUnread: true })], { smart: "done", state: { replies: confirmed("read", "unread") } });
  assert.equal(smartCounts.done, 1);
  assert.deepEqual(groups.map((group) => [group.id, group.threads.map((row) => row.id), group.action]), [["smart:done", ["read"], "archive-all"]]);
});

test("reason lines say who holds the ball", () => {
  const { state, queue } = model([thread("asks", { hasPendingInteraction: true })]);
  const asks = thread("asks", { hasPendingInteraction: true });
  assert.equal(triageReason(asks, queue?.entries.get("asks"), false, { state, nowEnabled: true, now: NOW })?.text, "Waiting for your answer");
  const promised = model([thread("p")], { state: { promised: { p: NOW - 3 * HOUR } } });
  assert.equal(triageReason(thread("p"), promised.queue?.entries.get("p"), false, { state: promised.state, nowEnabled: true, now: NOW })?.text, "Agent hasn’t reported back");
  // A quiet thread nobody holds has no reason line.
  const quiet = model([thread("q")]);
  assert.equal(triageReason(thread("q"), undefined, false, { state: quiet.state, nowEnabled: true, now: NOW }), undefined);
});

test("reported waits and release watches stay visible even after merge", () => {
  const { group, state } = model([
    thread("rollout"), thread("watched"), thread("reviewer"), thread("filed", { sectionId: "sec-research" }),
  ], { state: {
    blockers: { rollout: "release", reviewer: "external", filed: "release" },
    waitingOthers: { rollout: NOW, reviewer: NOW, filed: NOW },
    watching: { watched: { kind: "release", label: "Waiting for the next billing release" } },
    threadPrs: { rollout: [pr(1, "merged", "merged")], reviewer: [pr(2, "merged", "merged")] },
  } });
  assert.deepEqual(group("lane:waiting"), ["rollout", "watched", "reviewer"]);
  assert.deepEqual(group("section:sec-research"), ["filed"]);
  assert.deepEqual(group("lane:active"), []);
  assert.deepEqual(group("done"), []);
  for (const id of ["rollout", "watched", "filed"]) {
    const reason = triageReason(thread(id), undefined, false, { state, nowEnabled: true, now: NOW });
    assert.equal(reason?.text, "Waiting for release");
    assert.equal(reason?.urgent, false);
  }
});

test("sign-in takes precedence over a release watch until answered, including after reading", () => {
  const state: FlowState = {
    ...baseState, awaiting: { a: NOW }, blockers: { a: "signIn" },
    watching: { a: { kind: "release", label: "Next release" } },
  };
  for (const nowEnabled of [true, false]) {
    const result = model([thread("a")], { state, nowEnabled });
    assert.deepEqual(result.group(nowEnabled ? "now" : "needs-me"), ["a"]);
    assert.deepEqual(result.group("lane:waiting"), []);
    const options = { state, nowEnabled, now: NOW };
    const reason = (changes: Partial<PluginSidebarThread>) => triageReason(thread("a", changes), undefined, false, options);
    assert.equal(reason({})?.text, "Sign in to continue");
    assert.equal(reason({})?.urgent, true);
    assert.equal(reason({ status: "error" })?.text, "Run failed");
    assert.equal(reason({ hasPendingInteraction: true })?.text, "Waiting for your answer");
    assert.equal(reason({ status: "active" }), undefined);
    assert.equal(reason({ queuedWork: "waiting" }), undefined);
    const queued = model([thread("a", { queuedWork: "waiting" })], { state, nowEnabled });
    assert.deepEqual(queued.group("lane:waiting"), ["a"]);
  }
});

test("a live dependency, newer update or queued reply always vetoes old completion", () => {
  const threads = [
    thread("read-ask"), thread("failed", { queuedWork: "failed" }), thread("queued", { queuedWork: "waiting" }),
    thread("promised"), thread("watch"), thread("retry", { status: "error" }), thread("wait"),
    thread("worker", { activity: { workflows: 1, backgroundAgents: 0, backgroundCommands: 0, planMode: 0 } }),
    thread("parent"), thread("hidden", { isHidden: true, parentThreadId: "parent" }),
    thread("new", { latestAttentionAt: NOW }), thread("follow-up"), thread("unknown"),
  ];
  const state: Partial<FlowState> = {
    replies: Object.fromEntries(threads.map((t) => [t.id, { complete: true, at: NOW - HOUR, hash: t.id }])),
    awaiting: { "read-ask": NOW - HOUR, failed: NOW, queued: NOW },
    waitingOthers: { wait: NOW }, promised: { promised: NOW - 2 * HOUR },
    watching: { watch: { kind: "ci", label: "Watching checks" } },
    readyToGo: { "follow-up": NOW }, threadPrs: { unknown: [pr(5, "open", "checks_pending")] },
  };
  const { group } = model(threads, { state });
  assert.deepEqual(group("done"), []);
  assert.deepEqual(group("now"), ["read-ask"]);
  assert.deepEqual(group("stalled")?.sort(), ["failed", "promised", "retry"]);
  assert.deepEqual(group("running"), ["worker"]);
  assert.deepEqual(group("lane:waiting")?.sort(), ["queued", "unknown", "wait", "watch"]);
  assert.deepEqual(group("ready"), ["follow-up"]);
  assert.deepEqual(group("lane:active")?.sort(), ["new", "parent"]);
});

test("a live branch PR contributes to the same checks and filters as a tracked PR", () => {
  const threads = ["conflicts", "ready_to_merge", "checks_pending", "review_requested"].map((id) => withBranch(id));
  const { group, smartCounts } = model(threads, {
    branchPr: (t) => ({ state: "open", url: t.id, attention: t.id }),
  });
  assert.deepEqual(group("stalled"), ["conflicts"]);
  assert.deepEqual(group("ready"), ["ready_to_merge"]);
  assert.deepEqual(group("lane:waiting"), ["checks_pending", "review_requested"]);
  assert.equal(smartCounts.readyToMerge, 1);
  assert.equal(smartCounts.prAction, 1);
});
