// The pull request for a thread's current branch, read from bb's bundled
// GitHub PR Status plugin (it replaced experimental_useSidebarThreadPullRequest).
// Keyed by environment id; the plugin batches every key a mounted hook holds.
import { useMemo } from "react";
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

/**
 * The branch PRs for many environments in one query, keyed by environment id.
 * A list mounts this once instead of one `useBranchPr` per row. An environment
 * maps to null once known to have no PR (or GitHub PR Status can't tell), and is
 * missing while it loads.
 */
export function useBranchPrs(environmentIds: readonly (string | null | undefined)[]): ReadonlyMap<string, BranchPr | null> {
  // One stable key list per distinct set of environments, whatever order the rows are in.
  const joined = [...new Set(environmentIds.filter((id): id is string => Boolean(id)))].sort().join("\n");
  const keys = useMemo(() => (joined === "" ? [] : joined.split("\n")), [joined]);
  const { data } = useRpcKeyedQuery({
    pluginId: GITHUB_PR_STATUS,
    contract: githubPrStatus,
    method: "pullRequests",
    keys,
  });
  return useMemo(() => {
    const prs = new Map<string, BranchPr | null>();
    for (const key of keys) {
      const row = data?.[key];
      if (row) prs.set(key, row.outcome === "available" ? row.pullRequest : null);
    }
    return prs;
  }, [data, keys]);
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
