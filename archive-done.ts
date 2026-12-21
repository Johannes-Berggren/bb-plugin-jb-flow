import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { replyKey, reportsCompletion } from "./awaiting";
import { archiveHold, archiveTrees, workspaceArchiveHold } from "./conductor-triage";
import { GITHUB_PR_STATUS, githubPrStatus } from "./branch-pr-contract";
import { listThreadPages } from "./thread-list";
import { parseStatusReport } from "./thread-status";
import type { FlowState } from "./rpc-contract";

type Candidate = { threadId: string; members: Array<{ id: string; updatedAt: number; hash: string }> };

/** Revalidate the exact trees offered by Done. Never expand a stale selection to include a new child. */
export async function archiveDone(
  bb: BbPluginApi, roots: Candidate[], read: () => Promise<FlowState>,
  archive: (ids: string[]) => Promise<{ archived: number }>, isConductor: (id: string) => boolean,
) {
  const skipped: string[] = [];
  let archived = 0;
  for (const { threadId, members } of roots) {
    const expected = new Map(members.map((m) => [m.id, m]));
    const snapshot = async () => {
      const [threads, state] = await Promise.all([listThreadPages(bb, { includeHidden: true }), read()]);
      const root = threads.find((t) => t.id === threadId);
      if (!root || root.archivedAt !== null || root.deletedAt !== null || root.sectionId !== null) throw new Error("Thread moved");
      const tree = archiveTrees(threads)(root);
      if (!tree.length || tree.length !== expected.size) throw new Error("Thread tree changed");
      for (const t of tree) {
        const seen = expected.get(t.id);
        const reply = state.replies?.[t.id];
        if (!seen || seen.updatedAt !== t.updatedAt || t.visibility !== "visible" || isConductor(t.id) ||
            t.sectionId !== null || t.status !== "idle" || !reply?.complete || seen.hash !== reply.hash ||
            t.latestAttentionAt === null || reply.at < t.latestAttentionAt || (t.lastReadAt ?? 0) < t.latestAttentionAt) {
          throw new Error("Thread changed or has no confirmed completion");
        }
        const prs = (state.threadPrs[t.id] ?? []).filter((pr) => pr.state !== "merged" && pr.state !== "closed");
        const reason = archiveHold(t, state, !!state.snoozes[t.id], prs);
        if (reason || state.blockers?.[t.id] || state.running[t.id]) throw new Error(reason ?? "Outstanding work");
      }
      return { tree, state };
    };
    try {
      const { tree, state } = await snapshot();
      const environments = new Set<string>();
      for (const t of tree) {
        const { output } = await bb.sdk.threads.output({ threadId: t.id });
        const reply = state.replies![t.id]!;
        if (!output || replyKey(output) !== reply.hash ||
            (reply.correction !== "done" && !reportsCompletion(parseStatusReport(output, 0), output))) {
          throw new Error("Latest reply changed");
        }
        if (t.environmentId) environments.add(t.environmentId);
      }
      for (const id of environments) {
        const hold = await workspaceArchiveHold(bb, id);
        if (hold) throw new Error(hold);
      }
      const keys = [...new Set(tree.flatMap((t) => t.environmentId && t.environmentBranchName ? [t.environmentId] : []))];
      if (keys.length) {
        const branches = await bb.sdk.plugins.callRpc({
          pluginId: GITHUB_PR_STATUS, method: "pullRequests", input: { keys }, outputSchema: githubPrStatus.pullRequests.output,
        });
        for (const key of keys) {
          const branch = branches[key];
          if (!branch || branch.outcome === "unavailable") throw new Error("Could not verify branch PR");
          if (branch.outcome === "available" && !["merged", "closed"].includes(branch.pullRequest.state)) throw new Error("Open branch PR");
        }
      }
      await snapshot();
      if (!(await archive([threadId])).archived) throw new Error("BB could not archive the thread");
      archived++;
    } catch (error) {
      skipped.push(error instanceof Error ? error.message : "Could not verify this thread");
    }
  }
  return { archived, skipped };
}
