// The pull request for a thread's current branch, read from bb's bundled
// GitHub PR Status plugin (it replaced experimental_useSidebarThreadPullRequest).
// Keyed by environment id; the plugin batches every key a mounted hook holds.
import { experimental_useRpcKeyedQuery as useRpcKeyedQuery } from "@get-bb/plugin-sdk/app";
import { GITHUB_PR_STATUS, githubPrStatus, type BranchPr } from "./branch-pr-contract";

/**
 * The branch PR for an environment, or null: no environment, no PR, the machine
 * is offline, or GitHub PR Status is turned off.
 */
export function useBranchPr(environmentId: string | null | undefined): BranchPr | null {
  const { data } = useRpcKeyedQuery({
    pluginId: GITHUB_PR_STATUS,
    contract: githubPrStatus,
    method: "pullRequests",
    keys: environmentId ? [environmentId] : [],
  });
  const row = environmentId ? data?.[environmentId] : undefined;
  return row?.outcome === "available" ? row.pullRequest : null;
}

/** Combine the two PR sources without letting an older snapshot undo a merge. */
export function mergeBranchPrs<T extends { url: string; title: string; state: string; attention: string }>(
  tracked: readonly T[],
  branch: T | null,
  preferBranch = false,
): T[] {
  const prs = [...tracked];
  if (!branch) return prs;
  const index = prs.findIndex((pr) => pr.url.toLowerCase() === branch.url.toLowerCase());
  if (index === -1) prs.push(branch);
  else {
    const current = prs[index]!;
    // GitHub cannot reopen a merged PR. Closed PRs can be reopened, and open
    // PRs' checks change, so retain the caller's usual preference for those.
    if (current.state !== "merged" && (branch.state === "merged" || preferBranch)) {
      prs[index] = { ...current, title: branch.title, state: branch.state, attention: branch.attention };
    }
  }
  return prs;
}
