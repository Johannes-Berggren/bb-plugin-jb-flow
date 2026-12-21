import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";

/** Only the kind travels with the sidebar state, never the reply or sign-in link. */
export const BLOCKER_KINDS = ["signIn", "you", "release", "external"] as const;
export type Blocker = (typeof BLOCKER_KINDS)[number];
export const needsAction = (kind: Blocker | undefined) => kind === "signIn" || kind === "you";

/**
 * You've already answered: a message you sent waits in the thread's queue (behind
 * a running turn, or held by a concurrency limit). The ask is no longer on you.
 */
export const replyQueued = (thread: { queuedWork?: string }) => thread.queuedWork === "waiting";

/** Only an answer clears an ask. Reading changes its typography. */
export function needsReply(
  thread: { id: string; status: string; queuedWork?: string },
  awaiting: Record<string, number> | undefined,
  blockers?: Record<string, Blocker>,
): boolean {
  return thread.status === "idle" && !replyQueued(thread) &&
    (needsAction(blockers?.[thread.id]) || (awaiting?.[thread.id] !== undefined));
}

/**
 * Blocked on you (prompt, permission, failure or explicit action), or finished with a last
 * message that asks you something. Unread status updates don't count: they stay
 * in their section, in bold.
 */
export function needsMe(
  thread: Pick<PluginSidebarThread, "id" | "hasPendingInteraction" | "indicator" | "isUnread" | "status"> & { queuedWork?: string },
  awaiting: Record<string, number> | undefined,
  blockers?: Record<string, Blocker>,
): boolean {
  return (
    thread.hasPendingInteraction ||
    thread.indicator === "waiting-for-input" ||
    thread.indicator === "unread-error" || thread.status === "error" || thread.queuedWork === "failed" ||
    needsReply(thread, awaiting, blockers)
  );
}
