// @vitest-environment node
// What the server registers (rpc methods, agent tools, CLI commands, schedules,
// thread event handlers) and how a few of its handlers behave, end to end
// against bb's fake plugin host. Written before server.ts was split into
// modules, so the split can be checked against the server as it was.
import { describe, expect, it, vi } from "vitest";
import { createFakePluginHost, makePluginAgentConfigurationContext } from "@get-bb/plugin-sdk/testing";
import plugin from "./server";
import type { FlowState } from "./rpc-contract";
import * as github from "./gh";

const DAY = 86_400_000;

type Section = { id: string; name: string };

function thread(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    projectId: "proj_web",
    title: `Thread ${id}`,
    titleFallback: null,
    status: "idle",
    sectionId: null as string | null,
    parentThreadId: null,
    pinnedAt: null,
    archivedAt: null,
    deletedAt: null,
    visibility: "visible",
    hasPendingInteraction: false,
    latestAttentionAt: null,
    lastReadAt: null,
    createdAt: Date.now() - 30 * DAY,
    updatedAt: Date.now() - 30 * DAY,
    ...overrides,
  };
}

/** A fake host whose sections and threads behave like a small bb. */
function host(options: {
  settings?: Record<string, boolean | number | string>;
  threads?: ReturnType<typeof thread>[];
  output?: string;
  branchPrs?: Record<string, unknown>;
} = {}) {
  const sections: Section[] = [{ id: "sec_a", name: "Area" }];
  const threads = new Map((options.threads ?? []).map((entry) => [entry.id, { ...entry }]));
  const send = vi.fn(async (_input: unknown) => ({ ok: true, delivery: "sent" }));
  const fake = createFakePluginHost({
    pluginId: "jb-flow",
    settings: options.settings ?? {},
    sdk: {
      projects: { list: async () => [] },
      plugins: { callRpc: async () => options.branchPrs ?? {} },
      threads: {
        list: async (args: { sectionId?: string; offset: number; threadIds?: string[] }) =>
          args.offset > 0 ? [] : [...threads.values()].filter((entry) =>
            (args.sectionId === undefined || entry.sectionId === args.sectionId) && (!args.threadIds || args.threadIds.includes(entry.id))),
        get: async ({ threadId }: { threadId: string }) => threads.get(threadId) ?? thread(threadId),
        update: async ({ threadId, sectionId }: { threadId: string; sectionId: string | null }) => {
          const current = threads.get(threadId) ?? thread(threadId);
          threads.set(threadId, { ...current, sectionId });
          return threads.get(threadId);
        },
        markUnread: async () => ({}),
        send,
        stop: async () => ({}),
        open: async () => ({}),
        archive: async ({ threadId }: { threadId: string }) => ({ archivedThreadIds: [threadId] }),
        output: async () => ({ output: options.output ?? null }),
        conversationOutline: async () => ({
          items: [
            { role: "user", preview: "Ship the **billing** page" },
            { role: "assistant", preview: "Opened the PR   and waiting on review." },
          ],
        }),
        timeline: async () => ({ rows: [], timelinePage: { olderCursor: null } }),
      },
      threadSections: {
        list: async () => sections.map((section) => ({ ...section })),
        create: async ({ name }: { name: string }) => {
          const section = { id: `sec_${sections.length}`, name };
          sections.push(section);
          return section;
        },
      },
    } as never,
  });
  return { ...fake, sections, threads, send };
}

async function state(harness: ReturnType<typeof host>["harness"]) {
  return (await harness.callRpc("state_get", null)) as Record<string, unknown>;
}

describe("server surface", () => {
  it("registers the same rpc methods, tools, CLI commands, schedules and event handlers", async () => {
    const { bb, harness } = host();
    await plugin(bb);
    const { registrations } = harness;
    expect([...registrations.rpcMethods].sort()).toMatchInlineSnapshot(`
      [
        "archive",
        "archive_done",
        "auto_continue_get",
        "auto_continue_set",
        "catch_up_card",
        "conductor_briefs",
        "conductor_feed",
        "conductor_fleet",
        "conductor_list",
        "conductor_page",
        "conductor_start",
        "conductor_stop",
        "conductor_wake",
        "correct_reply",
        "decision_options",
        "deck_ack",
        "deck_report",
        "deck_take",
        "digest_keep",
        "digest_list",
        "due_set",
        "focus_report",
        "focus_set",
        "leftovers_clean",
        "leftovers_get",
        "migrate_areas",
        "needs_me_queue",
        "next_needs_me",
        "plan_approve",
        "plan_models",
        "pr_link",
        "pr_refresh",
        "pr_review_merge",
        "repo_config_get",
        "repo_config_set",
        "repo_run",
        "repo_status",
        "repo_stop",
        "section_order_set",
        "section_project_set",
        "snooze",
        "state_get",
        "tags_set",
        "thread_preview",
        "thread_reply",
        "thread_status",
        "thread_stop",
        "thread_watch_ci",
        "unreleased",
        "unsnooze",
        "wakeup_cancel",
        "wakeups_get",
        "workspace_assign",
        "workspace_mcp",
        "workspace_remove",
        "workspace_save",
        "workspaces_get",
        "your_move",
      ]
    `);
    expect(registrations.agentTools.map((tool) => tool.name)).toMatchInlineSnapshot(`
      [
        "snooze_thread",
        "wait_for_ci",
        "pr_status",
        "set_thread_due",
        "conductor_inbox",
        "fleet_status",
        "thread_brief",
        "merge_pr",
        "rerun_failed",
        "forward_to_thread",
        "thread_action",
        "post_briefing",
        "conductor_memory",
      ]
    `);
    expect(registrations.cli?.name).toBe("jb-flow");
    expect(registrations.cli?.commands.map((command) => command.name)).toMatchInlineSnapshot(`
      [
        "workspaces",
        "snooze",
        "due",
        "unsnooze",
        "snoozed",
        "wake-now",
        "leftovers",
        "deck",
        "pr-radar",
        "your-move",
        "focus-clients",
        "focused",
        "decisions",
        "stop",
        "tell",
        "needs-me",
        "next",
        "now",
        "wait-ci",
        "prs",
        "pr-link",
        "watches",
        "release-wait",
        "check-now",
        "repo",
        "repo-run",
        "repo-stop",
        "repo-config",
        "digest",
        "conductor",
      ]
    `);
    expect(registrations.schedules.map((schedule) => `${schedule.name} ${schedule.cron}`)).toMatchInlineSnapshot(`
      [
        "pr-refresh */10 * * * *",
        "release-watch */3 * * * *",
        "ci-watch */2 * * * *",
        "leftover-worktrees 0 8 * * 1",
        "wake-snoozed * * * * *",
        "stale-digest 0 8 * * 1-5",
        "conductor-wake * * * * *",
      ]
    `);
    expect(
      Object.fromEntries(Object.entries(registrations.threadEventHandlers).filter(([, count]) => count > 0)),
    ).toMatchInlineSnapshot(`
      {
        "experimental_thread.events": 2,
        "experimental_thread.parentChanged": 1,
        "thread.active": 4,
        "thread.archived": 7,
        "thread.created": 1,
        "thread.deleted": 5,
        "thread.failed": 1,
        "thread.idle": 7,
        "thread.unarchived": 1,
      }
    `);
  });

  it("gives a worker thread its tools and the hand-back instructions", async () => {
    const { bb, harness } = host();
    await plugin(bb);
    const config = await harness.resolveAgentConfiguration(makePluginAgentConfigurationContext({ thread: { id: "thr_a" } }));
    expect(config.tools.map((tool) => tool.name)).toMatchInlineSnapshot(`
      [
        "snooze_thread",
        "wait_for_ci",
        "pr_status",
        "set_thread_due",
      ]
    `);
    expect(config.instructions).toContain("**Goal:**");
  });

  it("prints the CLI usage", async () => {
    const { bb, harness } = host();
    await plugin(bb);
    const result = await harness.runCli(["help"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toMatchInlineSnapshot(`
      "Usage:
        bb jb-flow snooze <thread-id|--self> <when> [--note <text>]
        bb jb-flow unsnooze <thread-id|--self>
        bb jb-flow due <thread-id|--self> <when|none> [--reason <text>]
        bb jb-flow snoozed [--json]
        bb jb-flow wake-now
        bb jb-flow digest [--refresh] [--json]
        bb jb-flow focused [--json]                          The thread focused in BB
        bb jb-flow stop [<thread-id>|--focused]
        bb jb-flow tell <text…> [--thread <id>]              Send a message (default: focused thread)
        bb jb-flow needs-me [--json]                         Threads waiting on you
        bb jb-flow next                                      Open the next thread that needs you
        bb jb-flow wait-ci [--pr <n>] [--repo owner/name] [--for checks|reviews|both] [--after-green merge|continue|nothing] [--self|<thread-id>]
        bb jb-flow watches [--json]                          Auto-continues, release waiters, CI watches
        bb jb-flow conductor [status|start|stop|wake|inbox|briefing|log] [<workspace-id>] [--json]
        bb jb-flow prs [--self|<thread-id>] [--json]         PRs a thread created (all repos, stack order)
        bb jb-flow pr-link <pr-url> [--self|<thread-id>] [--remove]
        bb jb-flow release-wait [--self|<thread-id>]         Wake this thread on the next release
        bb jb-flow check-now                                 Run the release and CI checks immediately
        bb jb-flow repo [--self|<thread-id>]                 List repo commands and runs
        bb jb-flow repo-run <command-id> [--self|<thread-id>]
        bb jb-flow repo-stop <command-id> [--self|<thread-id>]
        bb jb-flow repo-config <project-name> <json|reset>

      <when>: 30m, 2h, 3d, 1w, today, tonight, tomorrow, mon…sun, next-week, YYYY-MM-DD, YYYY-MM-DDTHH:MM"
    `);
  });
});

describe("server handlers", () => {
  it("snoozes into a new Snoozed section and wakes back into the old one", async () => {
    const { bb, harness, threads, sections } = host({ threads: [thread("thr_a", { sectionId: "sec_a" })] });
    await plugin(bb);
    const record = (await harness.callRpc("snooze", { threadId: "thr_a", when: "2d", note: "check the review" })) as Record<string, unknown>;
    expect(record).toMatchObject({ note: "check the review", fromSectionId: "sec_a" });
    const snoozed = sections.find((section) => section.name === "😴 Snoozed")!;
    expect(threads.get("thr_a")?.sectionId).toBe(snoozed.id);
    const after = await state(harness);
    expect(after.snoozedSectionId).toBe(snoozed.id);
    expect(Object.keys(after.snoozes as object)).toEqual(["thr_a"]);
    const listed = await harness.runCli(["snoozed", "--json"]);
    expect(Object.keys(JSON.parse(listed.stdout))).toEqual(["thr_a"]);
    expect(await harness.callRpc("unsnooze", { threadId: "thr_a" })).toEqual({ removed: true });
    expect(threads.get("thr_a")?.sectionId).toBe("sec_a");
    expect(await harness.callRpc("unsnooze", { threadId: "thr_a" })).toEqual({ removed: false });
  });

  it("wakes a due snooze on the minute schedule and sends its note", async () => {
    const { bb, harness, threads, sections } = host();
    sections.push({ id: "sec_snz", name: "😴 Snoozed" });
    threads.set("thr_a", thread("thr_a", { sectionId: "sec_snz" }));
    await bb.storage.kv.set("snoozes", {
      thr_a: { until: Date.now() - 1000, note: "look again", fromSectionId: "sec_a", snoozedAt: Date.now() - DAY },
    });
    await plugin(bb);
    await harness.runSchedule("wake-snoozed");
    expect(threads.get("thr_a")?.sectionId).toBe("sec_a");
    expect(harness.sdk.callsTo("threads.markUnread")).toEqual([[{ threadId: "thr_a" }]]);
    expect(JSON.stringify(harness.sdk.callsTo("threads.send"))).toContain("⏰ Snooze reminder: look again");
    expect(await bb.storage.kv.get("snoozes")).toEqual({});
    expect((await harness.runCli(["wake-now"])).stdout).toBe("Woke 0 thread(s).");
  });

  it("backfills open blockers and replaces or clears them as work resumes", async () => {
    const t = thread("thr_a", { latestAttentionAt: 10, lastReadAt: 20 });
    const { bb, harness, send } = host({
      threads: [t],
      output: "**Goal:** Check production.\n**Blocked:** Waiting for production rollout.",
      settings: { nowQueue: true },
    });
    await bb.storage.kv.set("awaitingVersion", 14);
    await plugin(bb);
    const service = harness.runService("awaiting-backfill");
    try {
      await vi.waitFor(async () => expect((await state(harness)).blockers).toEqual({ thr_a: "release" }));
      expect(await harness.callRpc("needs_me_queue", null)).toEqual({ threadIds: [] });
      expect(send).not.toHaveBeenCalled();
      const idle = (lastAssistantText: string) =>
        harness.emitThreadEvent("thread.idle", { thread: t, lastAssistantText } as never);
      await idle("**Done:** Ready.\n**Blocked:** The console needs you to sign in.");
      expect((await state(harness)).blockers).toEqual({ thr_a: "signIn" });
      expect(await harness.callRpc("needs_me_queue", null)).toEqual({ threadIds: ["thr_a"] });
      await harness.emitThreadEvent("thread.active", { thread: t } as never);
      expect((await state(harness)).blockers).toEqual({});
      await idle("Waiting for release.");
      await idle("Finished.");
      expect((await state(harness)).blockers).toEqual({});
      await idle("Sign in to continue.");
      await harness.emitThreadEvent("thread.archived", { thread: t } as never);
      expect((await state(harness)).blockers).toEqual({});
    } finally {
      service.controller.abort();
      await service.done;
    }
  });

  it("does not revive old blockers when a live event wins a race with backfill", async () => {
    const threads = [thread("thr_first"), thread("thr_next")];
    const { bb, harness } = host({ threads });
    let finish!: (result: { output: string }) => void;
    const pending = new Promise<{ output: string }>((resolve) => { finish = resolve; });
    harness.sdk.stub("threads.output", () => pending);
    await plugin(bb);
    const service = harness.runService("awaiting-backfill");
    try {
      await vi.waitFor(() => expect(harness.sdk.callsTo("threads.output")).toHaveLength(1));
      for (const thread of threads) await harness.emitThreadEvent("thread.active", { thread } as never);
      finish({ output: "Please sign in to continue." });
      await vi.waitFor(async () => expect(await bb.storage.kv.get("awaitingVersion")).toBeDefined());
      expect((await state(harness)).blockers).toEqual({});
      expect(harness.sdk.callsTo("threads.output")).toHaveLength(1);
    } finally {
      service.controller.abort();
      await service.done;
    }
  });

  it("stores tags, section order and section projects in the state", async () => {
    const { bb, harness } = host();
    await plugin(bb);
    expect(await harness.callRpc("tags_set", { threadId: "thr_a", tags: ["billing", "billing", "api"] })).toEqual({ tags: ["billing", "api"] });
    await harness.callRpc("section_order_set", { order: ["sec_b", "sec_a"] });
    await harness.callRpc("section_project_set", { section: "sec_a", projectId: "proj_web" });
    await harness.callRpc("section_project_set", { section: "sec_b", projectId: "proj_api" });
    await harness.callRpc("section_project_set", { section: "sec_b", projectId: null });
    const after = await state(harness);
    expect(after).toMatchObject({ tags: { thr_a: ["billing", "api"] }, sectionOrder: ["sec_b", "sec_a"], sectionProjects: { sec_a: "proj_web" } });
    expect(Object.keys(after).sort()).toMatchInlineSnapshot(`
      [
        "awaiting",
        "blockers",
        "due",
        "focused",
        "laneSections",
        "machines",
        "projectShortNames",
        "promised",
        "readyToGo",
        "replies",
        "running",
        "sectionOrder",
        "sectionProjects",
        "snoozedSectionId",
        "snoozes",
        "stripProjectPrefixes",
        "tags",
        "threadPrs",
        "waitingOthers",
        "watching",
      ]
    `);
  });

  it("turns a section into a tag", async () => {
    const { bb, harness, threads } = host({ threads: [thread("thr_a", { sectionId: "sec_a" })] });
    await plugin(bb);
    expect(await harness.callRpc("migrate_areas", { sectionIds: ["sec_a"], moveToSectionId: null })).toEqual({ tagged: 1 });
    expect((await state(harness)).tags).toEqual({ thr_a: ["Area"] });
    expect(threads.get("thr_a")?.sectionId).toBeNull();
  });

  it("forgets an archived thread's tags", async () => {
    const { bb, harness } = host();
    await plugin(bb);
    await harness.callRpc("tags_set", { threadId: "thr_a", tags: ["billing"] });
    await harness.emitThreadEvent("thread.archived", { thread: { id: "thr_a" } } as never);
    expect((await state(harness)).tags).toEqual({});
  });

  it("builds the stale digest, keeps threads out of it and archives them", async () => {
    const { bb, harness } = host({ threads: [thread("thr_a"), thread("thr_b"), thread("thr_new", { updatedAt: Date.now() })] });
    await plugin(bb);
    const digest = (await harness.callRpc("digest_list", { refresh: true })) as { items: Array<Record<string, unknown>> };
    expect(digest.items).toMatchInlineSnapshot(`
      [
        {
          "idleDays": 30,
          "projectId": "proj_web",
          "summary": "Opened the PR and waiting on review.",
          "threadId": "thr_a",
          "title": "Thread thr_a",
        },
        {
          "idleDays": 30,
          "projectId": "proj_web",
          "summary": "Opened the PR and waiting on review.",
          "threadId": "thr_b",
          "title": "Thread thr_b",
        },
      ]
    `);
    expect(await harness.callRpc("digest_keep", { threadIds: ["thr_a"], days: 3 })).toEqual({ kept: 1 });
    const kept = (await harness.callRpc("digest_list", { refresh: false })) as { items: Array<{ threadId: string }> };
    expect(kept.items.map((item) => item.threadId)).toEqual(["thr_b"]);
    expect(await harness.callRpc("archive", { threadIds: ["thr_b"] })).toEqual({ archived: 1, failed: [] });
    const cleared = (await harness.callRpc("digest_list", { refresh: false })) as { items: unknown[] };
    expect(cleared.items).toEqual([]);
    const cli = await harness.runCli(["digest"]);
    expect(cli.stdout).toMatch(/^0 stale thread\(s\), generated /);
  });

  it("runs the morning digest schedule", async () => {
    const { bb, harness } = host({ threads: [thread("thr_a")] });
    await plugin(bb);
    await harness.runSchedule("stale-digest");
    expect(harness.logEntries.map((entry) => entry.message)).toContain("digest: 1 stale thread(s)");
  });

  it("switches auto-continue per thread", async () => {
    const { bb, harness } = host();
    await plugin(bb);
    expect(await harness.callRpc("auto_continue_get", { threadId: "thr_a" })).toEqual({ enabled: false, scheduledAt: null });
    expect(await harness.callRpc("auto_continue_set", { threadId: "thr_a", enabled: true })).toEqual({ enabled: true, scheduledAt: null });
    expect(await harness.callRpc("wakeups_get", { threadId: "thr_a" })).toEqual({ autoContinue: { enabled: true, scheduledAt: null }, watches: [] });
    expect(await bb.storage.kv.get("autoContinueThreads")).toEqual({ thr_a: true });
  });

  it("sets and clears a deadline from the agent tool and the CLI", async () => {
    const { bb, harness } = host();
    await plugin(bb);
    const set = await harness.callAgentTool("set_thread_due", { when: "2031-03-04", reason: "invoice" }, { threadId: "thr_a" });
    expect(String(set)).toMatch(/^Deadline set: /);
    expect((await state(harness)).due).toMatchObject({ thr_a: { reason: "invoice", source: "agent" } });
    const cleared = await harness.runCli(["due", "thr_a", "none"]);
    expect(cleared.stdout).toBe("Cleared the deadline on thr_a.");
    expect((await state(harness)).due).toEqual({});
  });

  it("answers the snooze and pr_status tools", async () => {
    const { bb, harness } = host();
    await plugin(bb);
    expect(String(await harness.callAgentTool("snooze_thread", { when: "3d", note: "ping Sam" }, { threadId: "thr_a" }))).toMatch(
      /^Snoozed until .+ with reminder: ping Sam\.$/,
    );
    expect(await harness.callAgentTool("pr_status", {}, { threadId: "thr_a" })).toMatchInlineSnapshot(`"No PRs linked to this thread. PRs opened with gh pr create are linked automatically; others via \`bb jb-flow pr-link <url> --self\`."`);
  });

  it("starts a review only for an idle thread's selected PR, after checking GitHub", async () => {
    const url = "https://github.com/acme/web-app/pull/12";
    const headRefOid = "b".repeat(40);
    const ready = {
      number: 12, url, title: "Fix export", state: "OPEN", isDraft: false, mergeable: "MERGEABLE",
      reviewDecision: null, headRefName: "fix/export", baseRefName: "main", headRefOid, mergedAt: null,
      commits: { nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS" } } }] },
    };
    const live = vi.spyOn(github, "ghGraphql")
      .mockResolvedValueOnce({ r0: { p12: ready } })
      .mockResolvedValueOnce({ repository: { pullRequest: { ...ready, reviewDecision: "REVIEW_REQUIRED" } } })
      .mockResolvedValue({ repository: { pullRequest: ready } });
    try {
      const { bb, harness, threads, send } = host({
        threads: [thread("thr_a"), thread("thr_b", { environmentId: "env_b" })],
        branchPrs: { env_b: { outcome: "available", pullRequest: { ...ready, state: "open", attention: "ready_to_merge" } } },
      });
      await plugin(bb);
      const click = { threadId: "thr_a", repo: "acme/web-app", number: 12 };
      await expect(harness.callRpc("pr_review_merge", click)).rejects.toThrow("Turn on Review & merge");
      await harness.setSettings({ reviewMerge: true });
      await harness.callRpc("pr_link", { threadId: "thr_a", url, remove: false });
      await expect(harness.callRpc("pr_review_merge", { ...click, number: 13 })).rejects.toThrow("no longer linked");
      threads.set("thr_a", thread("thr_a", { queuedWork: "waiting" }));
      await expect(harness.callRpc("pr_review_merge", click)).rejects.toThrow("idle thread");
      threads.set("thr_a", thread("thr_a"));
      await expect(harness.callRpc("pr_review_merge", click)).rejects.toThrow("no longer confirmed ready");
      expect(send).not.toHaveBeenCalled();

      await expect(harness.callRpc("pr_review_merge", click)).resolves.toEqual({ queued: false });
      expect(send).toHaveBeenCalledWith({
        threadId: "thr_a", mode: "start",
        input: [{ type: "text", mentions: [], text: expect.stringContaining(`${url}. I authorize`) }],
      });
      await expect(harness.callRpc("pr_review_merge", { ...click, threadId: "thr_b" })).resolves.toEqual({ queued: false });
      expect(send).toHaveBeenLastCalledWith({
        threadId: "thr_b", mode: "start",
        input: [{ type: "text", mentions: [], text: expect.stringContaining(`bb jb-flow pr-link ${url} --self`) }],
      });
    } finally {
      live.mockRestore();
    }
  });

  it("previews a thread from its last reply and outline", async () => {
    const { bb, harness } = host({
      output: "**Goal:** Ship [billing](https://example.com)\n**Done:** Opened the PR\n**Next:** Merge it\nThe page is up.\n1. Merge\n2. Wait",
    });
    await plugin(bb);
    expect(await harness.callRpc("thread_preview", { threadId: "thr_a" })).toMatchInlineSnapshot(`
      {
        "blocked": "",
        "done": "Opened the PR",
        "goal": "Ship billing",
        "latest": "The page is up. 1. Merge 2. Wait",
        "next": "Merge it",
        "prompts": 1,
      }
    `);
    expect(await harness.callRpc("decision_options", { threadId: "thr_a" })).toMatchInlineSnapshot(`
      {
        "mode": "choice",
        "options": [],
      }
    `);
    expect(await harness.callRpc("catch_up_card", { threadId: "thr_a", since: null })).toMatchInlineSnapshot(`
      {
        "move": null,
        "report": {
          "blocked": "",
          "done": "Opened the PR",
          "next": "Merge it",
        },
        "since": {
          "firstAt": null,
          "more": false,
          "otherPrompts": 0,
          "turns": 0,
          "yourPrompts": 0,
        },
      }
    `);
  });

  it("gives the Catch up card the one question a reply asks, and none when it asks several", async () => {
    const one = host({ output: "Two ways to ship this.\n\n**Decision needed:** Which rollout?\n1. Behind a flag (recommended)\n2. To everyone\n\nReply with the number." });
    await plugin(one.bb);
    expect(await one.harness.callRpc("catch_up_card", { threadId: "thr_a", since: null })).toMatchObject({
      move: {
        mode: "choice",
        title: "Decision needed: Which rollout?",
        options: [
          { n: 1, text: "Behind a flag", recommended: true },
          { n: 2, text: "To everyone", recommended: false },
        ],
      },
    });
    const steps = host({ output: "Two ways forward:\n1. Run it on staging\n2. Add a dashboard\n\nReply **go** for all, or **go 2**." });
    await plugin(steps.bb);
    expect(await steps.harness.callRpc("catch_up_card", { threadId: "thr_a", since: null })).toMatchObject({
      move: { mode: "go", options: [{ n: 1, text: "Run it on staging" }, { n: 2, text: "Add a dashboard" }] },
    });
    const none = host({ output: "All done. Nothing needs you." });
    await plugin(none.bb);
    expect(await none.harness.callRpc("catch_up_card", { threadId: "thr_a", since: null })).toMatchObject({ move: null, report: null });
  });

  it("answers the read-only CLI commands", async () => {
    const { bb, harness } = host({ threads: [thread("thr_a", { status: "error" }), thread("thr_b")] });
    await plugin(bb);
    const run = async (...argv: string[]) => {
      const result = await harness.runCli(argv);
      return `${result.exitCode} ${result.stdout || result.stderr}`;
    };
    expect(await run("watches")).toMatchInlineSnapshot(`"0 Nothing watched."`);
    expect(await run("your-move", "--json")).toMatchInlineSnapshot(`"0 {"count":0,"items":[]}"`);
    expect(await run("now", "--json")).toMatchInlineSnapshot(`"0 {"count":1,"threads":[{"id":"thr_a","title":"Thread thr_a","state":"blocked","reason":"failed · 30d","focused":false,"dueAt":null}],"moving":[]}"`);
    expect(await run("needs-me", "--json")).toMatchInlineSnapshot(`"0 {"count":1,"threads":[{"id":"thr_a","title":"Thread thr_a","status":"error"}]}"`);
    expect(await run("pr-radar", "--json")).toMatchInlineSnapshot(`"0 {"broken":[],"ready":[]}"`);
    expect(await run("conductor")).toMatchInlineSnapshot(`"0 No conductors. Turn on Conductor in the settings, then: bb jb-flow conductor start <workspace-id>"`);
    expect(await run("focused")).toMatchInlineSnapshot(`"1 No focused thread."`);
    expect(await run("deck")).toMatchInlineSnapshot(`"0 {"version":1,"focused":{"threadId":null,"title":null,"status":null,"options":[],"workspace":null,"panes":null},"needsMe":{"count":1},"yourMove":{"count":0,"oldestSince":null},"prRadar":{"broken":0,"ready":0},"now":{"count":1,"top":{"id":"thr_a","title":"Thread thr_a","state":"blocked","reason":"failed · 30d","focused":false,"dueAt":null}}}"`);
    expect(await run("workspaces")).toMatchInlineSnapshot(`"0 {"workspaces":[],"threadWorkspaces":{}}"`);
    expect(await run("nonsense")).toContain("Usage:");
    const classify = JSON.parse((await harness.runCli(["classify"])).stdout) as Array<Record<string, unknown>>;
    expect(classify.map(({ id, group, section }) => ({ id, group, section }))).toMatchInlineSnapshot(`
      [
        {
          "group": "needs-me",
          "id": "thr_a",
          "section": "Active",
        },
        {
          "group": "done",
          "id": "thr_b",
          "section": "Active",
        },
      ]
    `);
  });

  it("keeps device handoff opt-in and wakes a waiting controller on settings changes", async () => {
    const { bb, harness } = host();
    await plugin(bb);
    const read = async (...args: string[]) => JSON.parse((await harness.runCli(["deck", "--controller", ...args])).stdout);
    const off = await read();
    expect(off).toEqual({ version: expect.any(Number), enabled: false });
    expect((await harness.runCli(["deck", "--press", "a.1", "done"])).exitCode).toBe(1);
    const waiting = read("--wait", String(off.version));
    await harness.setSettings({ streamDeck: true });
    expect(await waiting).toMatchObject({ enabled: true, control: null });
    await harness.setSettings({ streamDeck: false });
    expect(await read()).toEqual({ enabled: false, version: expect.any(Number) });
    expect(JSON.parse((await harness.runCli(["deck"])).stdout)).not.toHaveProperty("enabled");
  });

  const visibleCard = {
    threadId: "card", updatedAt: 45, workspaceId: "billing", count: 2, inFocus: false, panes: null,
    actions: ["answer", "done", "keep", "snooze", "preset"],
    catchUp: { variant: "overlay", mode: "card", at: 1, of: 2, kept: 0, fresh: 0, presets: [] },
  };

  it("targets the card, rejects stale views and delivers one acknowledged press only once", async () => {
    const { bb, harness, send } = host({
      settings: { streamDeck: true }, threads: [thread("card", { updatedAt: 45, queuedWork: "none" }), thread("pane")],
      output: "Pick one or more options.\n1. CSV (recommended)\n2. JSON\n3. XLSX\nReply with one or more numbers, e.g. 1,3.",
    });
    await plugin(bb);
    await harness.callRpc("focus_report", { clientId: "pane", windowFocused: true, threadId: "pane" });
    const report = (client: string, revision: number, view: typeof visibleCard | null) =>
      harness.callRpc("deck_report", { client, revision, view });
    const snapshot = async () => JSON.parse((await harness.runCli(["deck", "--controller"])).stdout);
    const press = (token: string, ...args: string[]) => harness.runCli(["deck", "--press", token, ...args]);
    await report("tab", 2, visibleCard);
    await report("tab", 1, null);
    const { control, focused } = await snapshot();
    expect(control).toMatchObject({ token: "tab.2", count: 2, catchUp: { at: 1, of: 2 } });
    expect(focused).toMatchObject({ threadId: "card", options: [], decision: { mode: "multi" } });
    expect(JSON.parse((await harness.runCli(["deck"])).stdout).focused.threadId).toBe("pane");
    expect((await press("tab.1", "done")).exitCode).toBe(1);
    expect((await press("tab.2", "archive")).exitCode).toBe(1);
    expect((await press("tab.2", "preset", "fri")).exitCode).toBe(1);
    expect((await press("tab.2", "answer", "5")).exitCode).toBe(1);
    await report("another", 1, visibleCard);
    expect((await snapshot()).control).toBeNull();
    expect((await press("tab.2", "done")).exitCode).toBe(1);
    await report("another", 2, null);
    const result = press("tab.2", "answer", "3,1");
    const signal = () => harness.realtimeSignals.find(({ channel }) => channel === "jb-flow-deck");
    await vi.waitFor(() => expect(signal()).toBeDefined());
    const request = signal()!.payload as { token: string; id: string };
    expect(request).toEqual({ token: "tab.2", id: expect.any(String) });
    expect((await press("tab.2", "keep")).exitCode).toBe(1);
    expect(await harness.callRpc("deck_take", { ...request, token: "other" })).toBeNull();
    expect(await harness.callRpc("deck_take", request)).toEqual({ action: "answer", value: "1,3" });
    expect(await harness.callRpc("deck_take", request)).toBeNull();
    await harness.callRpc("deck_ack", { ...request, ok: true });
    expect((await result).exitCode).toBe(0);
    expect((await press("tab.2", "answer", "1")).exitCode).toBe(1);
    expect(send).not.toHaveBeenCalled();
  });

  it("checks the actual reply and cancels in-flight keys on disable", async () => {
    const { bb, harness, threads } = host({
      settings: { streamDeck: true }, threads: [thread("card", { updatedAt: 45, queuedWork: "none" })],
      output: "Next steps\n1. Inspect\n2. Test\nReply go for all, or go 1,2.",
    });
    await plugin(bb);
    const report = (revision: number) => harness.callRpc("deck_report", { client: "tab", revision, view: visibleCard });
    await report(1);
    const run = (revision: number, action: string, ...args: string[]) =>
      harness.runCli(["deck", "--press", "tab." + revision, action, ...args]);
    const result = run(1, "answer", "2");
    const signal = () => harness.realtimeSignals.filter(({ channel }) => channel === "jb-flow-deck");
    await vi.waitFor(() => expect(signal()).toHaveLength(1));
    const request = signal()[0].payload as { token: string; id: string };
    expect(await harness.callRpc("deck_take", request)).toEqual({ action: "answer", value: "go 2" });
    await harness.callRpc("deck_ack", { ...request, ok: false });
    expect((await result).exitCode).toBe(1);
    await report(2);
    threads.get("card")!.updatedAt++;
    expect((await run(2, "answer", "go")).exitCode).toBe(1);
    const pending = run(2, "done");
    await vi.waitFor(() => expect(signal()).toHaveLength(2));
    await harness.setSettings({ streamDeck: false });
    expect((await pending).exitCode).toBe(1);
    expect(await harness.callRpc("deck_take", signal()[1].payload)).toBeNull();
  });

  it("the deck snapshot names the focused thread's workspace and its color", async () => {
    const focusedThread = thread("thr_a");
    const { bb, harness } = host({ threads: [focusedThread] });
    await bb.storage.kv.set("workspaces", [
      { id: "acme", name: "Acme", projectIds: [focusedThread.projectId], sectionIds: [], pluginIds: [], sectionOrder: [], color: "teal" },
    ]);
    await plugin(bb);
    await harness.callRpc("focus_report", { clientId: "c1", threadId: "thr_a", windowFocused: true, interactedAt: Date.now(), origin: "http://localhost", userAgent: "test" });
    const deck = JSON.parse((await harness.runCli(["deck"])).stdout) as { focused: { threadId: string; workspace: unknown } };
    expect(deck.focused.threadId).toBe("thr_a");
    // The color by name for BB's own styles, and as sRGB for a key that can't read them.
    expect(deck.focused.workspace).toEqual({ id: "acme", name: "Acme", color: "teal", hex: "#47c7c7" });
    expect(deck.focused).toHaveProperty("panes", null);
  });

  it("the deck snapshot says where the focused pane sits in a split", async () => {
    const { bb, harness } = host({ threads: [thread("thr_a")] });
    await plugin(bb);
    await harness.callRpc("focus_report", { clientId: "c1", threadId: "thr_a", windowFocused: true, interactedAt: Date.now(), panes: { index: 2, total: 5 } });
    const deck = JSON.parse((await harness.runCli(["deck"])).stdout) as { focused: { panes: unknown } };
    expect(deck.focused.panes).toEqual({ index: 2, total: 5 });
  });

  it("opens the next thread that needs you", async () => {
    const { bb, harness } = host({ threads: [thread("thr_a", { status: "error" })] });
    await plugin(bb);
    expect(await harness.callRpc("next_needs_me", { archiveThreadId: null })).toEqual({ opened: "thr_a" });
    expect(harness.sdk.callsTo("threads.open")).toEqual([[{ threadId: "thr_a", file: null }]]);
  });

  it("uses the active tab’s sibling order for navigation and the controller, keeping urgency and the default intact", async () => {
    const { bb, harness } = host({
      settings: { streamDeck: true, nowQueue: true, createdRowOrder: true },
      threads: [
        thread("parent"),
        thread("created", { parentThreadId: "parent", hasPendingInteraction: true, createdAt: 2, updatedAt: 3, latestAttentionAt: 3 }),
        thread("updated", { parentThreadId: "parent", hasPendingInteraction: true, createdAt: 1, updatedAt: 5, latestAttentionAt: 5 }),
        thread("other", { hasPendingInteraction: true, latestAttentionAt: 4 }),
      ],
    });
    await plugin(bb);
    const scope = { workspaceId: null, createdRowOrder: false };
    expect(await harness.callRpc("needs_me_queue", scope)).toEqual({ threadIds: ["updated", "created", "other"] });
    expect(await harness.callRpc("next_needs_me", { ...scope, archiveThreadId: null })).toEqual({ opened: "updated" });
    const view = { ...visibleCard, ...scope, catchUp: null, actions: ["next"] };
    await harness.callRpc("deck_report", { client: "tab", revision: 1, view });
    expect(JSON.parse((await harness.runCli(["deck", "--controller"])).stdout).now.top.id).toBe("updated");
    expect(await harness.callRpc("needs_me_queue", null)).toEqual({ threadIds: ["created", "updated", "other"] });
  });

  it("lists the threads that need you, most urgent first", async () => {
    const { bb, harness } = host({ threads: [thread("thr_a", { status: "error" }), thread("thr_b"), thread("thr_c", { status: "error" })] });
    await plugin(bb);
    const { threadIds } = (await harness.callRpc("needs_me_queue", null)) as { threadIds: string[] };
    expect([...threadIds].sort()).toEqual(["thr_a", "thr_c"]);
  });

  it("lists the conductor rpc state while the setting is on", async () => {
    const { bb, harness } = host({ settings: { conductor: true } });
    await plugin(bb);
    expect(await harness.callRpc("conductor_briefs", null)).toEqual({ briefs: [] });
    expect(await harness.callRpc("conductor_list", null)).toEqual({ enabled: true, conductors: [] });
  });
});

describe("Done safeguards", () => {
  async function example(output = "**Done:** Updated the export.\n\n**Next:** Nothing pending.") {
    const t = thread("thr_a", { latestAttentionAt: 10, lastReadAt: 20, runtime: { displayStatus: "idle" },
      activity: {}, queuedWork: "none", lifecycleOwnerThreadId: null });
    const options = { threads: [t], output };
    const fake = host(options);
    await plugin(fake.bb);
    const { harness } = fake;
    const read = async () => (await state(harness)) as FlowState;
    await harness.emitThreadEvent("thread.idle", { thread: t, lastAssistantText: output } as never);
    const { hash, at } = (await read()).replies![t.id]!;
    const roots = [{ threadId: t.id, members: [{ id: t.id, updatedAt: t.updatedAt, hash }] }];
    const archive = () => harness.callRpc("archive_done", { roots });
    const correct = (value: string | null) => harness.callRpc("correct_reply", { threadId: t.id, hash, at, value });
    return { ...fake, t, options, read, archive, correct };
  }

  it("accepts an unchanged read tree and checks its actual output", async () => {
    const { archive, harness } = await example();
    expect(await archive()).toEqual({ archived: 1, skipped: [] });
    expect(harness.sdk.callsTo("threads.archive")).toHaveLength(1);
  });

  it("keeps a late ask even if the stored state still looks complete", async () => {
    const { options, archive, harness } = await example();
    options.output = "Do you want CSV or JSON?";
    expect(await archive()).toMatchObject({ archived: 0, skipped: ["Latest reply changed"] });
    expect(harness.sdk.callsTo("threads.archive")).toHaveLength(0);
  });

  it("does not expand an archive to a child the sidebar never saw", async () => {
    const { t, threads, archive, harness } = await example();
    threads.set("thr_b", thread("thr_b", { parentThreadId: t.id, visibility: "hidden" }));
    expect(await archive()).toMatchObject({ archived: 0, skipped: ["Thread tree changed"] });
    expect(harness.sdk.callsTo("threads.archive")).toHaveLength(0);
  });

  it("ties a correction to one idle reply and checks for fresh work", async () => {
    const { correct, read, t, harness, options } = await example("Ready for inspection.");
    await correct("reply");
    expect((await read()).awaiting).toEqual({ thr_a: 10 });
    await correct("done");
    expect((await read()).replies?.thr_a).toMatchObject({ complete: true, correction: "done" });
    expect((await read()).awaiting).toEqual({});
    await correct(null);
    expect((await read()).replies?.thr_a?.complete).toBe(false);
    options.output = "What should I do now?";
    await expect(correct("done")).rejects.toThrow(/reply changed/);
    await harness.emitThreadEvent("thread.active", { thread: t } as never);
    expect((await read()).replies).toEqual({});
  });

  it.each(["reply", "done"])("preserves an unchanged %s correction across rule upgrades", async (value) => {
    const { bb, harness, correct, read, send, threads, t } = await example("Ready for inspection.");
    await correct(value);
    const before = await read();
    async function upgrade() {
      await bb.storage.kv.set("awaitingVersion", 16);
      const service = harness.runService("awaiting-backfill");
      try {
        await vi.waitFor(async () => expect(await bb.storage.kv.get("awaitingVersion")).not.toBe(16));
      } finally {
        service.controller.abort();
        await service.done;
      }
    }
    await upgrade();
    expect((await read()).replies).toEqual(before.replies);
    expect((await read()).awaiting).toEqual(before.awaiting);
    // Even identical words on a later turn get a new classification.
    threads.set(t.id, thread(t.id, { ...t, latestAttentionAt: 11 }));
    await upgrade();
    const after = await read();
    expect(after.replies?.thr_a).toEqual({ at: 11, hash: before.replies!.thr_a!.hash, complete: false });
    expect(after.awaiting).toEqual({});
    expect(send).not.toHaveBeenCalled();
    expect(harness.sdk.callsTo("threads.archive")).toEqual([]);
    expect(harness.sdk.callsTo("threads.update")).toEqual([]);
  });
});
