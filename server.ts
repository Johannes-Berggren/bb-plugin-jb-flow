// jb-flow: snooze threads until a date, a daily stale-thread digest, and the
// state behind the Triage thread list in app.tsx.
//
// State lives in bb.storage.kv because thread plugin metadata is not part of
// thread list rows; the sidebar needs every snooze and tag in one read.
//
// This file is the composition root: it declares the settings, creates the
// stores and passes them to the modules that do the work, then registers the
// RPC handlers, schedules, agent tools and the CLI.
import { flowSettings } from "./flow-settings";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { archiveDone } from "./archive-done";
import { createActivity } from "./activity";
import { createAwaiting } from "./awaiting";
import { createChanges } from "./changes";
import { registerCli } from "./cli";
import { createConductor } from "./conductor";
import { createConductorStore } from "./conductor-store";
import { createConductorWiring } from "./conductor-wiring";
import { createDeckControl } from "./deck-control";
import { createDeck } from "./deck";
import { createFocus } from "./focus";
import { createLeftovers } from "./leftovers";
import { loadLocalConfig, readLocalConfigFile } from "./local-config";
import { createMachines } from "./machines";
import { migrate } from "./migrations";
import { createNowQueue, registerDueFromStatus, registerDueTool } from "./now-queue";
import { createNowStore } from "./now-store";
import { approvePlan, planModels } from "./plan-model";
import { createPrCi, registerPrTools } from "./pr-ci";
import { createPrTracker } from "./prs";
import { createRepoCommands } from "./repo-commands";
import { rpcContract } from "./rpc-contract";
import { createSnoozes, registerSnoozeTool } from "./snooze";
import { createStaleDigest } from "./stale-digest";
import { handBackInstructions } from "./status-prompt";
import { createThreadLists } from "./thread-cache";
import { threadPreviewRpc } from "./thread-preview";
import { createThreadStatus } from "./thread-status";
import { createTriageState } from "./triage-state";
import { createUnreleased } from "./unreleased";
import { autoContinueOverridesFor, createWakeups } from "./wakeups";
import { createWatchers } from "./watchers";
import { createWorkspaceStorage } from "./workspace-storage";
import { withWorkspaceMcp } from "./workspace-mcp";

export { rpcContract } from "./rpc-contract";
export type {
  ConductorBrief,
  ConductorFeed,
  ConductorFleetRow,
  ConductorPage,
  ConductorStatus,
  DigestItem,
  FlowState,
  Snooze,
} from "./rpc-contract";

export default async function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define(flowSettings);
  let { advancedConfig } = await settings.get();
  // A marketplace update replaces the plugin folder, and local.config.json with
  // it. Copy the file into the setting once, while it's still there.
  if (advancedConfig.trim() === "") {
    const file = readLocalConfigFile(bb);
    const used = Object.entries(file).filter(([, value]) => (Array.isArray(value) ? value.length : Object.keys(value).length) > 0);
    if (used.length > 0) {
      advancedConfig = JSON.stringify(Object.fromEntries(used), null, 2);
      await settings
        .experimental_set({ advancedConfig })
        .then(() => bb.log.info("copied local.config.json into the Advanced config setting; the file is no longer needed"))
        .catch((error) => bb.log.warn(`copying local.config.json failed: ${String(error)}`));
    }
  }
  const localConfig = loadLocalConfig(bb, advancedConfig);

  const { changed, bumpDeck, waitForDeckChange, deckVersion } = createChanges(bb);
  const threadLists = createThreadLists(bb);
  const { listAllActiveThreads, listThreadsCached } = threadLists;
  // A thread starting or stopping changes counts too: drop the cached list.
  const onThreadState = ({ thread }: { thread: { id: string } }) => {
    threadLists.invalidate();
    // Only a thread the cache doesn't know (new, or new environment) can change machines.
    machines.invalidateFor(thread.id);
    bumpDeck();
  };
  bb.events.on("thread.active", onThreadState);
  bb.events.on("thread.idle", onThreadState);

  const autoContinueOverrides = autoContinueOverridesFor(bb);

  // Late-bound: the awaiting tracker is created below.
  const focus = createFocus(bb, () => awaiting.snapshot(), () => findSnoozedSection());
  const unreleased = createUnreleased(bb);
  const machines = createMachines(bb);
  const prTracker = createPrTracker(bb, changed);
  const conductorWiring = createConductorWiring(settings);
  const { conductorSink } = conductorWiring;
  const watchers = createWatchers(
    bb,
    localConfig.releaseWatch,
    async (threadId) => (await autoContinueOverrides())[threadId] ?? (await settings.get()).autoContinue,
    changed,
    async (threadId) => ((await prTracker.byThread())[threadId] ?? []).map(({ repo, state, mergedAt }) => ({ repo, state, mergedAt })),
    conductorSink,
  );
  const wakeups = createWakeups(bb, { settings, changed, watchers, autoContinueOverrides });
  const { watchingByThread } = wakeups;
  const prCi = createPrCi({ bb, prTracker, watchers, listThreadsCached, reviewMergeEnabled: async () => (await settings.get()).reviewMerge });
  const { watchThreadCi, prRadar } = prCi;
  const activity = createActivity(bb, changed);
  const threadStatus = createThreadStatus(bb, changed);
  const awaiting = createAwaiting(bb, changed);
  const nowStore = createNowStore(bb, changed);
  const snoozes = createSnoozes(bb, { changed, awaiting });
  const { getSnoozes, findSnoozedSection, snooze, unsnooze, wakeDue } = snoozes;
  const staleDigest = createStaleDigest(bb, { settings, changed, getSnoozes, listAllActiveThreads, conductor: conductorWiring.current });
  const { getKept, buildDigest, readDigest, archive } = staleDigest;
  registerDueFromStatus(bb, { settings, nowStore });
  const initial = await settings.get();
  const workspaces = await withWorkspaceMcp(bb, createWorkspaceStorage(bb, changed), initial);
  settings.onChange((next) => workspaces.settingsChanged(next));
  const nowAndNext = createNowQueue(bb, {
    settings,
    awaiting,
    prTracker,
    nowStore,
    focus,
    findSnoozedSection,
    watchingByThread,
    listAllActiveThreads,
    workspaces: () => workspaces.read(),
  });
  const { currentNow, nextThread, yourMove } = nowAndNext;

  const control = createDeckControl(bb, initial.streamDeck, bumpDeck, async (action, view) => {
    if (action === "next") return nextThread(view.threadId, null, { workspaceId: view.workspaceId, createdRowOrder: view.createdRowOrder });
    if (action === "your-move") {
      const { items } = await yourMove({ withAsk: false });
      return (items.find((item) => item.threadId !== view.threadId) ?? items[0])?.threadId ?? null;
    }
    const { broken, ready } = await prRadar();
    const queue = [...broken, ...ready];
    return (queue.find((item) => item.threadId !== view.threadId) ?? queue[0])?.threadId ?? null;
  });

  const repo = createRepoCommands(bb, changed, localConfig.repoCommands);
  const leftovers = createLeftovers(bb);

  const triage = createTriageState(bb, {
    localConfig,
    changed,
    awaiting,
    machines,
    prTracker,
    watchingByThread,
    findSnoozedSection,
    getSnoozes,
    nowStore,
    activity,
    getKept,
    autoContinueOverrides,
    listAllActiveThreads,
  });
  const { forgetThreads, pruneThreadData } = triage;

  // --- RPC ------------------------------------------------------------------

  bb.rpc.register(rpcContract, {
    ...control.rpc,
    ...snoozes.rpc,
    ...staleDigest.rpc,
    ...wakeups.rpc,
    ...prCi.rpc,
    ...nowAndNext.rpc,
    ...triage.rpc,
    archive_done: ({ roots }) => archiveDone(bb, roots, triage.buildState, archive, (id) => !!conductorWiring.current()?.isConductor(id)),
    correct_reply: async ({ threadId, hash, at, value }) => {
      await awaiting.correct(threadId, hash, at, value);
      return { ok: true };
    },
    ...threadPreviewRpc(bb),
    ...conductorWiring.rpc,
    workspaces_get: () => workspaces.read(),
    workspace_mcp: ({ retry }) => workspaces.catalog(retry),
    workspace_save: (input) => workspaces.save(input),
    workspace_remove: async ({ id }) => { await workspaces.remove(id); return { ok: true }; },
    workspace_assign: async ({ threadId, workspaceId, automatic }) => { await workspaces.assign(threadId, workspaceId, automatic); return { ok: true }; },
    thread_status: ({ threadId, refresh }) => threadStatus.get(threadId, refresh),
    thread_stop: async ({ threadId }) => {
      await bb.sdk.threads.stop({ threadId });
      return { ok: true };
    },
    plan_models: ({ threadId, includeApprovalModel }) => planModels(bb.sdk, threadId, includeApprovalModel),
    plan_approve: async ({ threadId, model }) => {
      await approvePlan(bb.sdk, { threadId, model });
      return { ok: true };
    },
    thread_reply: async ({ threadId, text }) => {
      await bb.sdk.threads.send({ threadId, mode: "queue-if-active", input: [{ type: "text", text, mentions: [] }] });
      return { ok: true };
    },
    unreleased: ({ projectId, refresh }) => unreleased(projectId, refresh),
    leftovers_get: ({ refresh }) => leftovers.read(refresh),
    leftovers_clean: () => leftovers.clean(),
    focus_report: (input) => {
      const before = focus.focusedThreadId();
      focus.report(input);
      if (focus.focusedThreadId() !== before) bumpDeck();
      return { ok: true };
    },
    repo_status: ({ threadId }) => repo.status(threadId),
    repo_run: ({ threadId, commandId }) => repo.run(threadId, commandId),
    repo_stop: async ({ threadId, commandId }) => ({ stopped: await repo.stop(threadId, commandId) }),
    repo_config_get: () => repo.allCommands(),
    repo_config_set: async ({ projectName, commands }) => {
      await repo.setCommands(projectName, commands);
      return { ok: true };
    },
  });

  // --- schedules ------------------------------------------------------------

  bb.background.schedule("wake-snoozed", "* * * * *", async () => {
    const woken = await wakeDue();
    if (woken > 0) bb.log.info(`woke ${woken} snoozed thread(s)`);
  });
  bb.background.schedule("stale-digest", "0 8 * * 1-5", async () => {
    const digest = await buildDigest();
    bb.log.info(`digest: ${digest.items.length} stale thread(s)`);
    await pruneThreadData().catch((error) => bb.log.warn(`prune: ${String(error)}`));
    try {
      conductorWiring.current()?.prune();
    } catch (error) {
      bb.log.warn(`conductor prune: ${String(error)}`);
    }
  });

  bb.events.on("thread.archived", ({ thread }) => forgetThreads((threadId) => threadId === thread.id));

  // --- agent tool -----------------------------------------------------------

  registerSnoozeTool(bb, snooze);
  registerPrTools(bb, { prTracker, watchThreadCi });
  // configure() must answer synchronously, so keep the settings it reads at hand.
  let agentSettings = await settings.get();
  settings.onChange((next) => {
    control.configure(next.streamDeck);
    agentSettings = next;
  });
  registerDueTool(bb, nowStore);
  migrate(bb);
  await conductorWiring.load(createConductor(bb, {
    store: createConductorStore(() => bb.storage.database()),
    options: () => ({
      enabled: agentSettings.conductor === true,
      batchMinutes: Number(agentSettings.conductorBatchMinutes) || 0,
      prompt: agentSettings.conductorPrompt ?? "",
    }),
    workspaces: () => workspaces.read(),
    assignWorkspace: (threadId, workspaceId) => workspaces.assign(threadId, workspaceId, false),
    listThreads: () => listThreadsCached(),
    flow: async () => {
      const [replies, watching, threadPrs, focused, due] = await Promise.all([
        awaiting.snapshot(),
        watchingByThread(),
        prTracker.byThread(),
        nowStore.all(),
        nowStore.dueAll(),
      ]);
      return { ...replies, watching, threadPrs, focused, due };
    },
    snoozedSection: () => findSnoozedSection(),
    threadStatus: (threadId) => threadStatus.get(threadId, false),
    prsByThread: () => prTracker.byThread(),
    snooze: (threadId, when, note) => snooze(threadId, when, note),
    unsnooze: (threadId) => unsnooze(threadId),
    archive: (threadIds) => archive(threadIds),
    focus: (threadId, focused) => nowStore.set(threadId, focused),
    changed,
  }));
  bb.agents.configure((context) => {
    // A conductor gets its own tools and role; every other thread, the usual ones.
    const asConductor = conductorWiring.current()?.configureFor(context);
    if (asConductor) return asConductor;
    return {
      tools: ["snooze_thread", "wait_for_ci", "pr_status", ...(agentSettings.nowQueue ? ["set_thread_due"] : [])],
      skills: [],
      ...(agentSettings.autoStatus && agentSettings.threadMonitor
        ? { instructions: handBackInstructions(agentSettings.statusPrompt, agentSettings.nowQueue) }
        : {}),
    };
  });

  // --- CLI ------------------------------------------------------------------

  const { decisionsFor, deckSnapshot } = createDeck({ control, settings, listThreadsCached, awaiting, prRadar, focus, findSnoozedSection, currentNow, workspaces });

  registerCli(bb, {
    settings,
    workspaces,
    snooze,
    unsnooze,
    getSnoozes,
    wakeDue,
    nowStore,
    watchThreadCi,
    prTracker,
    prRadar,
    findSnoozedSection,
    awaiting,
    watchingByThread,
    watchers,
    leftovers,
    repo,
    focus,
    waitForDeckChange,
    deckVersion,
    deckPress: control.press,
    deckSnapshot,
    decisionsFor,
    currentConductor: conductorWiring.current,
    yourMove,
    nextThread,
    currentNow,
    readDigest,
  });

  bb.log.info("loaded");
}
