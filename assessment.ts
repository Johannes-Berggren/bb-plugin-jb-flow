import type { PluginSidebarThread as Thread } from "@get-bb/plugin-sdk/app";
import type { FlowState } from "./rpc-contract";
import { QUIET_MS } from "./activity.ts";
import { replyQueued } from "./needs-me.ts";
import { BLOCKER_LABEL, actionablePr, blockerFor, entryFor, sidebarNowThread, sidebarPrReason } from "./now-model.ts";

export type ThreadKind = "reply" | "stuck" | "running" | "waiting" | "ready" | "open" | "done";
export type Assessment = { kind: ThreadKind; reason: string; since: number; quiet?: boolean };
export const attentionNeeded = ({ kind }: Assessment) => kind === "reply" || kind === "stuck";
export const runningTurn = (t: Thread) => ["active", "starting", "stopping"].includes(t.status);
export const backgroundWork = (t: Thread) => Object.values(t.activity ?? {}).some((count) => count > 0);

/** A single explanation for automatic sections, project alerts and the dashboard.
 * Filing, snoozes and the eligibility of the whole tree are separate from this thread’s status. */
export function assessThread(t: Thread, state: FlowState | null, now: number, prs: readonly { state: string; attention?: string }[] | null): Assessment {
  const { id, latestAttentionAt: since } = t;
  const result = (kind: ThreadKind, reason: string): Assessment => ({ kind, reason, since });
  const input = sidebarNowThread(t, false);
  if (input.blocked === "input") return result("reply", "Waiting for your answer");
  if (input.blocked === "failed") return result("stuck", t.queuedWork === "failed" ? "Queued reply failed" : "Run failed");
  if (t.runtimeStatus === "waiting-for-host") return result("waiting", "Waiting for host");
  if (runningTurn(t) || ["starting", "active", "stopping"].includes(t.runtimeStatus)) {
    const run = state?.running[id];
    const quiet = !!run && now - run.lastEventAt > QUIET_MS;
    return { kind: "running", reason: quiet ? "Quiet since last event" : t.indicatorLabel ?? "Running",
      quiet, since: quiet ? run.lastEventAt : run?.since ?? since };
  }
  if (replyQueued(t)) return result("waiting", "Reply queued");
  if (t.status === "pending" || t.runtimeStatus === "pending" || t.runtimeStatus === "provisioning") return result("waiting", "Waiting to start");
  if (!state) return result("open", "Loading status");
  // entryFor and actionablePr read only this thread’s PRs.
  const flow = { ...state, threadPrs: { [id]: (prs ?? []).map(({ state, attention }) => ({ state, attention: attention ?? "" })) } };
  const entry = entryFor(input, flow, now);
  const blocker = blockerFor(input, state);
  if (entry.state === "yours" || entry.state === "blocked") {
    return { kind: "reply", reason: blocker ? BLOCKER_LABEL[blocker] : "Waiting for your answer", since: entry.since };
  }
  if (backgroundWork(t)) return result("running", "Background work");
  if (entry.state === "stalled") return result("stuck", "Agent hasn’t reported back");
  const pr = actionablePr(input, flow);
  if (pr && pr !== "ready_to_merge") return result("stuck", sidebarPrReason(pr)!);
  const watch = state.watching[id];
  if (watch) return result("waiting", watch.label || "Watch active");
  if (blocker || entry.state === "others" || state.waitingOthers[id] !== undefined)
    return result("waiting", blocker ? BLOCKER_LABEL[blocker] : "Waiting on others");
  if (state.promised[id] !== undefined) return result("waiting", "Follow-up promised · no watch");
  if (pr || entry.state === "go") return result("ready", pr ? "Ready to merge" : "Optional follow-up");
  if (!prs) return result("open", "Branch PR status unknown");
  if (prs.some((p) => p.state !== "merged" && p.state !== "closed")) {
    return prs.some((p) => p.attention === "checks_pending")
      ? result("waiting", "Checks pending") : result("open", "PR still open");
  }
  const evidence = state.replies?.[id];
  if (t.isUnread) return result("open", "Unread update");
  if (t.status !== "idle" || state.running[id] || state.snoozes[id]) return result("open", "Status changing");
  if (state.focused[id] !== undefined || state.due[id]) return result("open", "In Focus or has a deadline");
  if (!evidence || evidence.at < since) return result("open", "Latest reply unverified");
  if (evidence.complete) return result("done", evidence.correction ? "Marked done" : "Completion confirmed");
  if (prs.length && prs.every((p) => p.state === "merged")) return result("open", "PR merged · completion unconfirmed");
  return result("open", "No clear next step");
}
