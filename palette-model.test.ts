import assert from "node:assert/strict";
import { test } from "node:test";
import {
  frecencyBoost,
  home,
  browse,
  onlyInWorkspace,
  matchToken,
  placeBelongs,
  placeNameMatches,
  slug,
  matchesShortcut,
  parseQuery,
  pushRecent,
  recordUse,
  search,
  searchShortcuts,
  serverHits,
  shortcutLabel,
  triageKey,
  type PaletteInput,
  type PalettePr,
  type PaletteThread,
  type Section,
} from "./palette-model.ts";
import type { PaletteTriage, PaletteTriageGroup, SmartId } from "./triage-model.ts";

const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;

const thread = (id: string, displayTitle: string, changes: Partial<PaletteThread> = {}): PaletteThread => ({
  id,
  projectId: "p1",
  displayTitle,
  sectionId: null,
  status: "idle",
  indicator: "none",
  hasPendingInteraction: false,
  isUnread: false,
  isPinned: false,
  isHidden: false,
  isArchived: false,
  updatedAt: NOW - 10 * 24 * HOUR,
  latestAttentionAt: NOW - 10 * 24 * HOUR,
  environment: null,
  ...changes,
});

const pr = (number: number, attention: PalettePr["attention"], changes: Partial<PalettePr> = {}): PalettePr => ({
  repo: "acme/web-app",
  number,
  title: `Change ${number}`,
  url: `https://github.com/acme/web-app/pull/${number}`,
  state: "open",
  attention,
  ...changes,
});

const input = (changes: Partial<PaletteInput> = {}): PaletteInput => ({
  threads: [],
  projects: [
    { id: "p1", name: "web-app", isPersonal: false },
    { id: "p2", name: "billing-api", isPersonal: false },
  ],
  sections: [],
  workspaces: [],
  workspaceOf: {},
  selectedWorkspace: null,
  flow: { awaiting: {}, promised: {}, waitingOthers: {}, readyToGo: {}, running: {}, watching: {}, snoozes: {}, tags: {}, threadPrs: {}, focused: {}, due: {} },
  currentThreadId: null,
  recent: [],
  frecency: {},
  actions: [],
  server: null,
  files: null,
  now: NOW,
  ...changes,
});

const ids = (sections: readonly Section[]) => sections.map((section) => section.id);
const itemIds = (section: Section | undefined) => section?.items.map((item) => item.id) ?? [];
const group = (sections: readonly Section[], id: string) => sections.find((section) => section.id === id);
const nowFlow = (changes: Partial<NonNullable<PaletteInput["flow"]>>) => ({ ...input().flow!, ...changes });

test("parseQuery splits is: filters from words", () => {
  assert.deepEqual(parseQuery("  Fix is:running  billing is:Needs is:bogus "), {
    text: "Fix billing is:bogus",
    tokens: ["fix", "billing", "is:bogus"],
    filters: ["running", "needs"],
    places: [],
    partial: null,
  });
});

test("parseQuery reads place words, with aliases, and the one still being typed", () => {
  const query = parseQuery("fix in:Billing section:prio ws:");
  assert.equal(query.text, "fix");
  assert.deepEqual(query.places, [
    { key: "in", value: "billing" },
    { key: "lane", value: "prio" },
  ]);
  assert.deepEqual(query.partial, { key: "ws", value: "", prefix: "ws:" });
  assert.equal(parseQuery("project:web ").partial, null);
  assert.deepEqual(parseQuery("project:web").places, [{ key: "in", value: "web" }]);
  // Other words with a colon stay text.
  assert.equal(parseQuery("http://acme.test").text, "http://acme.test");
});

test("place names match at word starts of their slug", () => {
  assert.equal(slug("  Billing API "), "billing-api");
  assert.equal(placeNameMatches("bill", "Billing API"), true);
  assert.equal(placeNameMatches("api", "Billing API"), true);
  assert.equal(placeNameMatches("billing-a", "Billing API"), true);
  assert.equal(placeNameMatches("ill", "Billing API"), false);
  assert.equal(placeNameMatches("prio", "🔥 Priority"), true);
});

test("matchToken prefers word starts and keeps ranges on the original text", () => {
  assert.deepEqual(matchToken("bill", "Fix billing")?.ranges, [[4, 8]]);
  assert.ok(matchToken("bill", "Billing")!.score > matchToken("bill", "Fix billing")!.score);
  assert.ok(matchToken("ill", "Fix billing")!.score < matchToken("bill", "Fix billing")!.score);
  // Initials, then close letters in order; far-apart letters don't count.
  assert.deepEqual(matchToken("fb", "Fix billing")?.ranges, [[0, 1], [4, 5]]);
  assert.ok(matchToken("fxb", "fix billing") !== null);
  assert.equal(matchToken("zq", "Fix billing"), null);
  assert.equal(matchToken("fg", "xfooooooooooooog"), null);
});

test("a name doesn't match letters spread across a title's words", () => {
  assert.equal(matchToken("stian", "Configure stage lighting and lasers"), null);
  assert.equal(matchToken("stian", "Ask optimization"), null);
  assert.equal(matchToken("stian", "Enhance loading state animations"), null);
  assert.deepEqual(matchToken("stian", "Sync with Stian")?.ranges, [[10, 15]]);
  assert.ok(matchToken("stian", "Christiansen notes") !== null);
});

test("loose letter matches only count in titles", () => {
  const flow = { ...input().flow!, threadPrs: { b: [pr(1, "merged", { title: "Pay all endpoints, then test everything" })] } };
  const threads = [thread("a", "Command palette"), thread("b", "Exports")];
  // "palette" is in no PR title as a word, though its letters are, in order.
  assert.deepEqual(itemIds(group(search(input({ threads, flow }), "all", "palette"), "threads")), ["thread:a"]);
  assert.equal(matchToken("plt", "Command palette") !== null, true);
  assert.equal(matchToken("plt", "Command palette", true), null);
  assert.equal(matchToken("palette", "feat(platform-addons): let the worker write"), null);
  const prs = { ...input().flow!, threadPrs: { b: [pr(872, "merged", { title: "platform-addons: let the sync worker write" }), pr(20, "merged", { title: "Palette: ⌘K" })] } };
  assert.deepEqual(itemIds(search(input({ threads, flow: prs }), "prs", "palette")[0]), ["pr:https://github.com/acme/web-app/pull/20"]);
});

test("a word-start title hit outranks a mid-word one", () => {
  const sections = search(
    input({ threads: [thread("a", "Unbilled invoices"), thread("b", "Billing export")] }),
    "all",
    "bill",
  );
  assert.deepEqual(itemIds(group(sections, "threads")), ["thread:b", "thread:a"]);
  const first = group(sections, "threads")!.items[0]!;
  assert.deepEqual(first.kind === "thread" && first.ranges, { title: [[0, 4]] });
});

test("threads match on project, branch, tags and PR numbers too", () => {
  const flow = { ...input().flow!, tags: { c: ["urgent"] }, threadPrs: { d: [pr(123, "checks_failed")] } };
  const threads = [
    thread("a", "Login", { projectId: "p2" }),
    thread("b", "Cleanup", { environment: { branchName: "feat/dark-mode" } }),
    thread("c", "Docs"),
    thread("d", "Export"),
  ];
  const find = (query: string) => itemIds(group(search(input({ threads, flow }), "all", query), "threads"));
  assert.deepEqual(find("billing"), ["thread:a"]);
  assert.deepEqual(find("dark"), ["thread:b"]);
  assert.deepEqual(find("urgent"), ["thread:c"]);
  assert.deepEqual(find("#123"), ["thread:d"]);
});

test("#123 finds the PR first in the PR scope", () => {
  const flow = { ...input().flow!, threadPrs: { d: [pr(12, "ready_to_merge"), pr(123, "checks_failed")] } };
  const sections = search(input({ threads: [thread("d", "Export")], flow }), "prs", "123");
  assert.deepEqual(ids(sections), ["prs"]);
  assert.equal(sections[0]!.items[0]!.id, "pr:https://github.com/acme/web-app/pull/123");
});

test("is: filters narrow threads and list them without text", () => {
  const flow = { ...input().flow!, snoozes: { b: { until: NOW + HOUR, note: null, fromSectionId: null, snoozedAt: NOW } } };
  const threads = [
    thread("a", "Deploy", { status: "active" }),
    thread("b", "Notes"),
    thread("c", "Question", { hasPendingInteraction: true }),
  ];
  const find = (query: string) => itemIds(group(search(input({ threads, flow }), "all", query), "threads"));
  assert.deepEqual(find("is:running"), ["thread:a"]);
  assert.deepEqual(find("is:snoozed"), ["thread:b"]);
  assert.deepEqual(find("is:needs"), ["thread:c"]);
  assert.deepEqual(find("is:needs deploy"), []);
  // Filters only apply to threads: no new-thread row for a bare filter.
  assert.equal(group(search(input({ threads, flow }), "all", "is:running"), "compose"), undefined);
});

test("scopes show one kind; actions keep their order without text", () => {
  const actions = [
    { id: "next", title: "Open the next thread that needs me" },
    { id: "new", title: "New thread" },
  ];
  assert.deepEqual(itemIds(search(input({ actions }), "actions", "")[0]), ["action:next", "action:new"]);
  const places = search(input({ workspaces: [{ id: "ws", name: "Client work" }] }), "places", "client");
  assert.deepEqual(ids(places), ["places"]);
  assert.deepEqual(itemIds(places[0]), ["workspace:ws"]);
  // Opening a project ranks above starting a thread in it; an empty scope lists each project once.
  assert.deepEqual(itemIds(search(input(), "places", "billing")[0]), ["project:p2", "project-new:p2"]);
  assert.deepEqual(itemIds(search(input(), "places", "")[0]), ["project:p1", "project:p2"]);
});

test("a new thread from the query is always offered last", () => {
  const sections = search(input({ threads: [thread("a", "Fix billing")] }), "all", "fix billing");
  assert.equal(sections.at(-1)!.id, "compose");
  assert.deepEqual(sections.at(-1)!.items[0], { kind: "compose", id: "compose", prompt: "fix billing" });
  assert.deepEqual(ids(search(input(), "all", "nothing matches this")), ["compose"]);
  assert.equal(group(search(input(), "actions", "new"), "compose"), undefined);
});

test("the current workspace, frecency and attention lift a thread", () => {
  const threads = [thread("a", "Report"), thread("b", "Report")];
  const plain = itemIds(group(search(input({ threads }), "all", "report"), "threads"));
  assert.deepEqual(plain, ["thread:a", "thread:b"]);
  const inWorkspace = input({ threads, workspaces: [{ id: "ws", name: "Ops" }], workspaceOf: { b: "ws" }, selectedWorkspace: "ws" });
  assert.deepEqual(itemIds(group(search(inWorkspace, "all", "report"), "threads")), ["thread:b", "thread:a"]);
  const used = input({ threads, frecency: { "thread:b": { count: 3, last: NOW - HOUR } } });
  assert.deepEqual(itemIds(group(search(used, "all", "report"), "threads")), ["thread:b", "thread:a"]);
  const waiting = input({ threads: [threads[0]!, thread("b", "Report", { indicator: "waiting-for-input" })] });
  assert.deepEqual(itemIds(group(search(waiting, "all", "report"), "threads")), ["thread:b", "thread:a"]);
});

test("server hits add a snippet to listed threads and append the rest", () => {
  const response = {
    active: {
      results: [
        { matches: [{ text: "Fix billing", sourceKind: "title", highlightRanges: [] }, { text: "the invoice total is wrong", sourceKind: "user_message", highlightRanges: [{ start: 4, end: 11 }] }], thread: { id: "a", title: "Fix billing", titleFallback: null, projectId: "p1", archivedAt: null, updatedAt: NOW } },
        { matches: [{ text: "send the invoice", sourceKind: "assistant_message", highlightRanges: [{ start: 9, end: 16 }] }], thread: { id: "b", title: "Mail", titleFallback: null, projectId: "p1", archivedAt: null, updatedAt: NOW } },
        { matches: [], thread: { id: "h", title: "Hidden", titleFallback: null, projectId: "p1", archivedAt: null, updatedAt: NOW, visibility: "hidden" } },
      ],
    },
    archived: {
      results: [{ matches: [], thread: { id: "z", title: null, titleFallback: "Old invoice run", projectId: "p2", archivedAt: NOW - HOUR, updatedAt: NOW - HOUR } }],
    },
  };
  const server = serverHits(response);
  assert.deepEqual(server.map((hit) => [hit.threadId, hit.archived]), [["a", false], ["b", false], ["z", true]]);
  assert.equal(server[2]!.title, "Old invoice run");
  const sections = search(input({ threads: [thread("a", "Invoice fixes"), thread("b", "Mail")], server }), "all", "invoice");
  const listed = group(sections, "threads")!.items[0]!;
  assert.equal(listed.kind === "thread" && listed.snippet?.text, "the invoice total is wrong");
  assert.deepEqual(itemIds(group(sections, "messages")), ["thread:b"]);
  assert.deepEqual(itemIds(group(sections, "archived")), ["thread:z"]);
});

const SMART_IDS: SmartId[] = ["needs", "stalled", "yourMove", "readyToGo", "running", "prAction", "readyToMerge", "autopilot", "done"];
/** The sidebar's model as the palette gets it: groups, and only the sets a test names. */
const triageOf = (
  groups: Array<Partial<PaletteTriageGroup> & { id: string; threadIds: string[] }>,
  { sets = {}, ...extra }: Partial<Omit<PaletteTriage, "sets">> & { sets?: Partial<Record<SmartId, string[]>> } = {},
): PaletteTriage => ({
  groups: groups.map((group) => ({ title: group.id, count: group.threadIds.length, collapsed: false, ...group })),
  sets: Object.fromEntries(SMART_IDS.map((id) => [id, new Set(sets[id] ?? [])])) as unknown as PaletteTriage["sets"],
  counts: Object.fromEntries(SMART_IDS.map((id) => [id, sets[id]?.length ?? 0])) as PaletteTriage["counts"],
  nowRank: new Map(),
  moving: new Set(),
  hosts: {},
  ...extra,
});

test("home follows the sidebar: open groups list their first rows, folded ones are one row, Recent follows Stalled", () => {
  const nowIds = Array.from({ length: 9 }, (_, index) => `n${index}`);
  const threads = [
    ...nowIds.map((id) => thread(id, `Now ${id}`)),
    thread("m", "Moving"),
    thread("s", "Stalled"),
    ...["a1", "a2", "a3", "a4", "a5"].map((id) => thread(id, `Active ${id}`)),
    thread("d1", "Done one"),
    thread("d2", "Done two"),
    thread("r", "Recent elsewhere"),
    thread("x", "Archived", { isArchived: true }),
    thread("here", "Current"),
  ];
  const triage = triageOf([
    { id: "now", title: "Now", threadIds: nowIds },
    { id: "moving", title: "Moving", threadIds: ["m"], collapsed: true },
    { id: "stalled", title: "Stalled", threadIds: ["s"] },
    { id: "lane:active", title: "Active", threadIds: ["a1", "a2", "a3", "a4", "a5"] },
    { id: "done", title: "Done", threadIds: ["d1", "d2", "x"], collapsed: true },
  ]);
  const sections = home(
    input({
      threads,
      triage,
      currentThreadId: "here",
      recent: ["here", "a1", "x", "a5", "s", "r"],
      actions: [{ id: "snooze", title: "Snooze…", thread: true }, { id: "next", title: "Next" }],
    }),
  );
  assert.deepEqual(ids(sections), ["group:now", "group:stalled", "recent", "group:lane:active", "collapsed", "this-thread"]);
  // Now shows as many rows as the sidebar's, then the rest as one row.
  assert.deepEqual(itemIds(group(sections, "group:now")), [...nowIds.slice(0, 7).map((id) => `thread:${id}`), "group-more:now"]);
  assert.deepEqual(itemIds(group(sections, "group:lane:active")), ["thread:a1", "thread:a2", "thread:a3", "thread:a4", "group-more:lane:active"]);
  // Recent leaves out what's listed, the current thread and archived ones; a5 is past Active's first rows.
  assert.deepEqual(itemIds(group(sections, "recent")), ["thread:a5", "thread:r"]);
  const folded = group(sections, "collapsed")!.items;
  assert.deepEqual(folded.map((item) => item.id), ["group:moving", "group:done"]);
  // An archived thread doesn't count.
  assert.deepEqual(folded[1], { kind: "group", id: "group:done", groupId: "done", name: "Done", count: 2, more: false });
  assert.deepEqual(itemIds(group(sections, "this-thread")), ["action:snooze"]);
});

test("a sidebar group opens as a list in its order, and searches inside it", () => {
  const threads = [thread("d1", "Ship exports"), thread("d2", "Ship invoices"), thread("o", "Ship other")];
  const all = input({ threads, triage: triageOf([{ id: "done", title: "Done", threadIds: ["d2", "d1"], collapsed: true }]) });
  const place = { kind: "group" as const, id: "done", name: "Done" };
  assert.deepEqual(browse(all, place, "").map((section) => section.items.map((item) => item.id)), [["thread:d2", "thread:d1"]]);
  assert.deepEqual(itemIds(group(browse(all, place, "ship"), "threads")).sort(), ["thread:d1", "thread:d2"]);
  assert.equal(placeBelongs(all, place)("o", "p1"), false);
});

test("the sidebar's filters, tags and machines narrow threads", () => {
  const threads = ["s", "y", "g", "d", "m", "t", "h", "plain"].map((id) => thread(id, `Task ${id}`));
  const all = input({
    threads,
    flow: nowFlow({ tags: { t: ["urgent"] } }),
    triage: triageOf([], { sets: { stalled: ["s"], yourMove: ["y"], readyToGo: ["g"], done: ["d"] }, moving: new Set(["m"]), hosts: { h: "Mac Studio" } }),
  });
  const found = (query: string) => itemIds(group(search(all, "threads", query), "threads"));
  assert.deepEqual(found("is:stalled"), ["thread:s"]);
  assert.deepEqual(found("is:your-move"), ["thread:y"]);
  assert.deepEqual(found("is:yourmove"), ["thread:y"]);
  assert.deepEqual(found("is:ready"), ["thread:g"]);
  assert.deepEqual(found("is:done"), ["thread:d"]);
  assert.deepEqual(found("is:moving"), ["thread:m"]);
  assert.deepEqual(found("tag:urg"), ["thread:t"]);
  assert.deepEqual(found("task #urgent"), ["thread:t"]);
  assert.deepEqual(found("on:mac"), ["thread:h"]);
  // Without the sidebar's model they match nothing, rather than everything.
  assert.deepEqual(itemIds(group(search(input({ threads }), "threads", "is:stalled"), "threads")), []);
  // A number after # is still text, for a PR.
  assert.deepEqual(parseQuery("#12 fix").tokens, ["#12", "fix"]);
});

test("is:, # and on: complete as you type", () => {
  const all = input({
    threads: [thread("t", "Tagged"), thread("h", "Elsewhere")],
    flow: nowFlow({ tags: { t: ["urgent"], gone: ["stale-tag"] } }),
    triage: triageOf([], { sets: { stalled: ["t"] }, hosts: { h: "Mac Studio" } }),
  });
  const completing = (query: string) => itemIds(group(search(all, "all", query), "complete"));
  assert.deepEqual(completing("is:sta"), ["complete:is:stalled"]);
  assert.ok(completing("is:").includes("complete:is:your-move"));
  // Only tags on threads here.
  assert.deepEqual(completing("fix #"), ["complete:#urgent"]);
  assert.deepEqual(completing("on:"), ["complete:on:mac-studio"]);
  const stalled = group(search(all, "all", "is:st"), "complete")!.items[0]!;
  assert.deepEqual(stalled.kind === "complete" && [stalled.label, stalled.detail], ["Stalled", "1"]);
});

test("ranking follows the sidebar: Now by its order, then Stalled, Your move, Running; Done sinks", () => {
  const threads = [
    thread("plain", "Task plain"),
    thread("done", "Task done"),
    thread("run", "Task run", { status: "active" }),
    thread("move", "Task move"),
    thread("stuck", "Task stuck"),
    thread("second", "Task second"),
    thread("first", "Task first"),
  ];
  const triage = triageOf([], { sets: { stalled: ["stuck"], yourMove: ["move"], done: ["done"] }, nowRank: new Map([["first", 0], ["second", 1]]) });
  assert.deepEqual(itemIds(group(search(input({ threads, triage }), "threads", "task"), "threads")), [
    "thread:first",
    "thread:second",
    "thread:stuck",
    "thread:move",
    "thread:run",
    "thread:plain",
    "thread:done",
  ]);
});

test("home falls back to the latest threads before any visit", () => {
  const threads = [thread("a", "Old", { updatedAt: NOW - 5 * HOUR }), thread("b", "New", { updatedAt: NOW - HOUR })];
  assert.deepEqual(itemIds(group(home(input({ threads })), "recent")), ["thread:b", "thread:a"]);
});

test("frecency grows with use and halves every three days", () => {
  const once = recordUse({}, "thread:a", NOW);
  const twice = recordUse(once, "thread:a", NOW);
  assert.ok(frecencyBoost(twice["thread:a"], NOW) > frecencyBoost(once["thread:a"], NOW));
  const fresh = frecencyBoost(once["thread:a"], NOW);
  const later = frecencyBoost(once["thread:a"], NOW + 3 * 24 * HOUR);
  assert.ok(later < fresh && later > 0);
  assert.equal(frecencyBoost(undefined, NOW), 0);
  const capped = ["a", "b", "c"].reduce((all, id, index) => recordUse(all, id, NOW + index, 2), {});
  assert.deepEqual(Object.keys(capped).sort(), ["b", "c"]);
  assert.deepEqual(pushRecent(["a", "b", "c"], "b", 2), ["b", "a"]);
});

test("searchShortcuts follows bb's binding for this platform", () => {
  assert.deepEqual(searchShortcuts(null, "mac"), [{ key: "k", mod: true }]);
  const bindings = [
    { command: "palette.open", shortcut: { key: "p", mod: true, shift: true } },
    { command: "thread.search", shortcut: { key: "k", mod: true } },
    { command: "thread.search", shortcut: { key: "j", control: true }, when: { all: ["windowsPlatform"] } },
  ];
  assert.deepEqual(searchShortcuts(bindings, "mac"), [{ key: "k", mod: true }]);
  assert.equal(searchShortcuts(bindings, "windows").length, 2);
  // Unbound: no takeover.
  assert.deepEqual(searchShortcuts([bindings[0]!], "mac"), []);
});

test("matchesShortcut maps Mod per platform and survives Option/Shift keys", () => {
  const event = (changes: Partial<Parameters<typeof matchesShortcut>[0]>) => ({ key: "k", code: "KeyK", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...changes });
  const modK = { key: "k", mod: true };
  assert.equal(matchesShortcut(event({ metaKey: true }), modK, "mac"), true);
  assert.equal(matchesShortcut(event({ ctrlKey: true }), modK, "mac"), false);
  assert.equal(matchesShortcut(event({ ctrlKey: true }), modK, "linux"), true);
  assert.equal(matchesShortcut(event({ metaKey: true, shiftKey: true, key: "K" }), modK, "mac"), false);
  assert.equal(matchesShortcut(event({ metaKey: true, altKey: true, key: "˚" }), { key: "k", mod: true, alt: true }, "mac"), true);
  assert.equal(shortcutLabel({ key: "k", mod: true, shift: true }, "mac"), "⇧⌘K");
  assert.equal(shortcutLabel({ key: "k", mod: true }, "windows"), "Ctrl+K");
});

test("a capped group ends with a Show all row into its scope", () => {
  const threads = Array.from({ length: 11 }, (_, index) => thread(`t${index}`, `Task ${index}`));
  const sections = search(input({ threads }), "all", "task");
  const listed = group(sections, "threads")!;
  assert.equal(listed.items.length, 9);
  assert.deepEqual(listed.items.at(-1), { kind: "more", id: "more:threads", scope: "threads", label: "Show all 11 threads" });
  // The scope itself lists them all, without the row.
  const all = search(input({ threads }), "threads", "task");
  assert.equal(all[0]!.items.length, 11);
  assert.equal(all[0]!.items.some((item) => item.kind === "more"), false);
  assert.equal(group(all, "compose"), undefined);
});

test("the files scope keeps bb's order and highlights names", () => {
  const files = [
    { name: "palette.tsx", path: "src/palette.tsx" },
    { name: "palette-model.ts", path: "src/palette-model.ts" },
    { name: "README.md", path: "README.md" },
  ];
  const sections = search(input({ files }), "files", "pal");
  assert.deepEqual(ids(sections), ["files"]);
  assert.deepEqual(itemIds(sections[0]), ["file:src/palette.tsx", "file:src/palette-model.ts", "file:README.md"]);
  const first = sections[0]!.items[0]!;
  assert.deepEqual(first.kind === "file" && first.ranges.title, [[0, 3]]);
  // Files only show in their own scope.
  assert.equal(group(search(input({ files }), "all", "pal"), "files"), undefined);
});


test("is:focus and is:due narrow threads", () => {
  const threads = [thread("a", "Alpha"), thread("b", "Beta"), thread("c", "Gamma")];
  const flow = nowFlow({ focused: { a: 1 }, due: { b: { at: NOW + HOUR, reason: null, source: "agent", setAt: 0 } } });
  assert.deepEqual(itemIds(group(search(input({ threads, flow }), "threads", "is:focus"), "threads")), ["thread:a"]);
  assert.deepEqual(itemIds(group(search(input({ threads, flow }), "threads", "is:due"), "threads")), ["thread:b"]);
});

test("threads come first, then message matches, ahead of PRs and places that match better", () => {
  const flow = { ...input().flow!, threadPrs: { b: [pr(7, "merged", { title: "Acme flow" })] } };
  const server = [{ threadId: "c", title: "Notes", projectId: "p1", archived: false, updatedAt: NOW, snippet: { text: "the acme flow is slow", ranges: [] } }];
  const order = (threads: PaletteThread[]) =>
    ids(search(input({ threads, flow, server, workspaces: [{ id: "w", name: "Acme flow" }] }), "all", "acme flow")).filter((id) => id !== "compose");
  // "b" matches through its PR's title, weaker than the PR and workspace themselves.
  assert.deepEqual(order([thread("b", "Other"), thread("c", "Notes")]).slice(0, 2), ["threads", "messages"]);
  // With no title match, message matches still lead.
  const noTitle = order([thread("c", "Notes")]);
  assert.equal(noTitle[0], "messages");
  assert.ok(noTitle.indexOf("prs") > 0 && noTitle.indexOf("places") > 0);
});


test("inside a workspace, only its threads, their messages and their PRs are searched", () => {
  const all = input({
    threads: [thread("t1", "Fix exports"), thread("t2", "Fix invoices", { projectId: "p2" })],
    workspaces: [{ id: "web", name: "Web" }],
    selectedWorkspace: "web",
    recent: ["t2", "t1"],
    flow: {
      ...input().flow!,
      threadPrs: { t1: [pr(1, "checks_failed", { title: "Fix exports" })], t2: [pr(2, "checks_failed", { title: "Fix invoices" })] },
    },
    server: [
      { threadId: "t2", title: "Fix invoices", projectId: "p2", archived: false, updatedAt: NOW, snippet: null },
      { threadId: "old1", title: "Fix exports, take one", projectId: "p1", archived: true, updatedAt: NOW, snippet: null },
      { threadId: "old2", title: "Fix invoices, take one", projectId: "p2", archived: true, updatedAt: NOW, snippet: null },
    ],
  });
  // Web owns project p1.
  const scoped = onlyInWorkspace(all, (_threadId, projectId) => projectId === "p1");
  assert.deepEqual(scoped.threads.map((t) => t.id), ["t1"]);
  assert.deepEqual(scoped.recent, ["t1"]);
  assert.deepEqual(Object.keys(scoped.flow!.threadPrs), ["t1"]);
  assert.deepEqual(scoped.server!.map((hit) => hit.threadId), ["old1"]);

  const found = search(scoped, "all", "fix").flatMap((section) => section.items.map((item) => item.id));
  assert.equal(found.some((id) => id.includes("t2") || id.includes("/pull/2")), false);
  assert.equal(found.includes("thread:t1"), true);
});

test("a loaded thread moved out of the workspace stays out, even when its project belongs", () => {
  const all = input({
    threads: [thread("t1", "Fix exports")],
    server: [{ threadId: "t1", title: "Fix exports", projectId: "p1", archived: false, updatedAt: NOW, snippet: null }],
  });
  // t1 was moved to another workspace by hand: belongs says no for it, yes for its project.
  const scoped = onlyInWorkspace(all, (threadId, projectId) => threadId !== "t1" && projectId === "p1");
  assert.deepEqual(scoped.threads, []);
  assert.deepEqual(scoped.server, []);
});

test("in:, ws: and lane: narrow threads and hide the other groups", () => {
  const all = input({
    threads: [
      thread("t1", "Fix exports", { sectionId: "s1" }),
      thread("t2", "Fix invoices", { projectId: "p2" }),
      thread("t3", "Fix login", { projectId: "p2", sectionId: "s1" }),
    ],
    sections: [{ id: "s1", name: "Priority" }],
    lanes: [{ sectionId: "s1", title: "Priority" }, { sectionId: null, title: "Active" }],
    workspaces: [{ id: "w1", name: "Back office" }],
    workspaceOf: { t1: null, t2: "w1", t3: "w1" },
    actions: [{ id: "fix", title: "Fix everything" }],
  });
  const threadsOf = (raw: string) => itemIds(group(search(all, "all", raw), "threads"));
  assert.deepEqual(threadsOf("fix in:bill").sort(), ["thread:t2", "thread:t3"]);
  assert.deepEqual(threadsOf("fix in:bill lane:prio"), ["thread:t3"]);
  assert.deepEqual(threadsOf("fix lane:active"), ["thread:t2"]);
  assert.deepEqual(threadsOf("ws:back-office lane:prio"), ["thread:t3"]);
  assert.deepEqual(threadsOf("ws:no-workspace"), ["thread:t1"]);
  // A filter keeps the list to threads, as is: does.
  assert.deepEqual(ids(search(all, "all", "fix in:web ")).filter((id) => id !== "compose"), ["threads"]);
});

test("archived message hits pass in: by their project only", () => {
  const all = input({
    server: [
      { threadId: "old1", title: "Fix exports", projectId: "p1", archived: true, updatedAt: NOW, snippet: null },
      { threadId: "old2", title: "Fix invoices", projectId: "p2", archived: true, updatedAt: NOW, snippet: null },
    ],
  });
  assert.deepEqual(itemIds(group(search(all, "all", "fix in:billing"), "archived")), ["thread:old2"]);
  assert.equal(group(search(all, "all", "fix lane:prio"), "archived"), undefined);
});

test("a place word being typed offers to complete it first", () => {
  const all = input({
    threads: [thread("t1", "Fix exports")],
    sections: [{ id: "s1", name: "Priority" }, { id: "s2", name: "Ideas" }],
    lanes: [{ sectionId: "s1", title: "Priority" }],
  });
  const sections = search(all, "all", "fix in:b");
  assert.equal(sections[0]!.id, "complete");
  assert.deepEqual(
    sections[0]!.items.map((item) => (item.kind === "complete" ? [item.text, item.detail] : [])),
    [["in:billing-api", "Project"]],
  );
  const lanes = search(all, "all", "lane:").find((section) => section.id === "complete")!;
  assert.deepEqual(lanes.items.map((item) => (item.kind === "complete" ? `${item.text} ${item.detail}` : "")), ["lane:priority Lane", "lane:ideas Section"]);
  // No workspaces, nothing to complete.
  assert.equal(group(search(all, "all", "ws:"), "complete"), undefined);
  // Typed and followed by a space: done.
  assert.equal(group(search(all, "all", "in:billing-api "), "complete"), undefined);
});

test("sections and lanes are places you can find", () => {
  const all = input({ sections: [{ id: "s1", name: "Priority" }, { id: "s2", name: "Ideas" }], lanes: [{ sectionId: "s1", title: "Priority" }] });
  const places = group(search(all, "all", "prio"), "places")!;
  assert.deepEqual(places.items[0], { kind: "section", id: "section:s1", sectionId: "s1", name: "Priority", lane: true, ranges: { title: [[0, 4]] } });
  assert.equal(itemIds(group(search(all, "places", ""), "places")).includes("section:s2"), true);
});

test("browsing a project groups its threads by lane, then section, then unfiled", () => {
  const all = input({
    threads: [
      thread("a", "Unfiled one"),
      thread("b", "Low one", { sectionId: "low" }),
      thread("c", "Priority one", { sectionId: "prio" }),
      thread("d", "Other project", { projectId: "p2", sectionId: "prio" }),
      thread("e", "In an idea", { sectionId: "ideas" }),
      thread("f", "Gone section", { sectionId: "deleted" }),
      thread("g", "Archived", { isArchived: true }),
    ],
    sections: [{ id: "ideas", name: "Ideas" }, { id: "prio", name: "Priority" }, { id: "low", name: "Low priority" }],
    lanes: [{ sectionId: "prio", title: "Priority" }, { sectionId: null, title: "Active" }, { sectionId: "low", title: "Low priority" }],
  });
  const place = { kind: "project" as const, id: "p1", name: "web-app" };
  const sections = browse(all, place, "");
  assert.deepEqual(
    sections.map((section) => [section.title, section.items.map((item) => item.id)]),
    [
      ["Priority", ["thread:c"]],
      ["Active", ["thread:a", "thread:f"]],
      ["Low priority", ["thread:b"]],
      ["Ideas", ["thread:e"]],
    ],
  );
  // Typing searches only the project.
  assert.deepEqual(itemIds(group(browse(all, place, "one"), "threads")).sort(), ["thread:a", "thread:b", "thread:c", "thread:f"]);
});

test("browsing without lanes puts unfiled threads last; a workspace groups by project", () => {
  const all = input({
    threads: [thread("a", "Unfiled"), thread("b", "Filed", { sectionId: "s1" }), thread("c", "Billing", { projectId: "p2" })],
    sections: [{ id: "s1", name: "Ideas" }],
    workspaces: [{ id: "w1", name: "Everything" }],
    workspaceOf: { a: "w1", b: "w1", c: "w1" },
  });
  assert.deepEqual(browse(all, { kind: "project", id: "p1", name: "web-app" }, "").map((section) => section.title), ["Ideas", "No section"]);
  const byProject = browse(all, { kind: "workspace", id: "w1", name: "Everything" }, "");
  assert.deepEqual(byProject.map((section) => section.title).sort(), ["billing-api", "web-app"]);
  assert.deepEqual(browse(all, { kind: "workspace", id: "unassigned", name: "No workspace" }, ""), []);
  assert.deepEqual(browse(all, { kind: "section", id: "s1", name: "Ideas" }, "").map((section) => section.items.map((item) => item.id)), [["thread:b"]]);
});

test("placeBelongs judges unloaded threads by project only", () => {
  const all = input({ threads: [thread("t1", "One", { sectionId: "s1" })] });
  assert.equal(placeBelongs(all, { kind: "project", id: "p2", name: "billing-api" })("old", "p2"), true);
  assert.equal(placeBelongs(all, { kind: "section", id: "s1", name: "Ideas" })("old", "p1"), false);
  assert.equal(placeBelongs(all, { kind: "section", id: "s1", name: "Ideas" })("t1", "p1"), true);
  assert.equal(placeBelongs(all, { kind: "workspace", id: null, name: "All" })("old", "p1"), true);
});

test("triageKey reads ⌥ and the physical key, and leaves typing alone", () => {
  const key = (code: string, changes: Partial<{ key: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean }> = {}) => ({
    key: "Dead",
    code,
    metaKey: false,
    ctrlKey: false,
    altKey: true,
    shiftKey: false,
    ...changes,
  });
  const lanes = ["1", "2", "3"];
  assert.deepEqual(triageKey(key("KeyE"), lanes, true, "mac"), { kind: "archive" });
  assert.deepEqual(triageKey(key("KeyS", { key: "ß" }), lanes, true, "mac"), { kind: "snooze" });
  assert.deepEqual(triageKey(key("KeyU"), lanes, true, "mac"), { kind: "unread" });
  assert.deepEqual(triageKey(key("KeyF", { key: "ƒ" }), lanes, true, "mac"), { kind: "focus" });
  assert.equal(triageKey(key("KeyF", { key: "ƒ" }), lanes, false, "mac"), null);
  assert.deepEqual(triageKey(key("Digit3", { key: "£" }), lanes, true, "mac"), { kind: "lane", key: "3" });
  assert.equal(triageKey(key("Digit5", { key: "∞" }), lanes, true, "mac"), null);
  // Plain letters, ⌘/Ctrl, Shift and AltGr (Ctrl+Alt) aren't row keys.
  assert.equal(triageKey(key("KeyE", { altKey: false, key: "e" }), lanes, true, "mac"), null);
  assert.equal(triageKey(key("KeyE", { metaKey: true }), lanes, true, "mac"), null);
  assert.equal(triageKey(key("KeyE", { shiftKey: true }), lanes, true, "mac"), null);
  assert.equal(triageKey(key("KeyE", { ctrlKey: true, key: "€" }), lanes, true, "windows"), null);
  // ⌥2 types @ on a Nordic Mac keyboard: it stays typing. Alt+2 on Windows says "2" and is a row key.
  assert.equal(triageKey(key("Digit2", { key: "@" }), lanes, true, "mac"), null);
  assert.deepEqual(triageKey(key("Digit2", { key: "2" }), lanes, true, "windows"), { kind: "lane", key: "2" });
});
