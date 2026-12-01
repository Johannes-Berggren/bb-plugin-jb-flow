// Which workspace a thread started from the new-thread composer goes to.
// "auto" leaves it to the usual rule (parent, section, project); "unassigned"
// is No workspace; anything else is a workspace id.
import { workspaceForThread, type WorkspaceState, type WorkspaceThread } from "./workspaces.ts";

export type NewThreadWorkspace = "auto" | "unassigned" | (string & {});

/** How long after sending the new thread may take to open before we stop waiting for it. */
export const ASSIGN_WINDOW_MS = 60_000;
/** Clock skew allowed between the thread's server timestamp and the send in this browser. */
const CREATED_SLACK_MS = 30_000;

/**
 * The composer's choice: what the user picked, else the workspace tab in view.
 * A pick that no longer exists falls back the same way.
 */
export function newThreadWorkspace(
  picked: NewThreadWorkspace | null,
  selectedTab: string | null,
  state: WorkspaceState,
): NewThreadWorkspace {
  const exists = (id: string | null) =>
    id === "auto" || id === "unassigned" || state.workspaces.some((workspace) => workspace.id === id);
  if (picked !== null && exists(picked)) return picked;
  if (selectedTab !== null && exists(selectedTab)) return selectedTab;
  return "auto";
}

export type ArmedAssignment = { target: NewThreadWorkspace; at: number };

/**
 * Once the thread just sent from the new-thread composer is open, what to do
 * with it: wait (not open yet), drop the assignment (too late, or nothing to
 * change), or assign it. Only a root thread created around the send counts,
 * so opening an older thread right after sending never moves it.
 */
export function resolveAssignment(
  armed: ArmedAssignment,
  openThreadId: string | null,
  threads: readonly (WorkspaceThread & { createdAt: number })[],
  state: WorkspaceState,
  now: number,
): { kind: "wait" } | { kind: "drop" } | { kind: "assign"; threadId: string; workspaceId: string | null } {
  if (now - armed.at > ASSIGN_WINDOW_MS) return { kind: "drop" };
  const thread = openThreadId ? threads.find((candidate) => candidate.id === openThreadId) : undefined;
  if (!thread) return { kind: "wait" };
  if (thread.parentThreadId !== null || thread.createdAt < armed.at - CREATED_SLACK_MS) return { kind: "wait" };
  if (armed.target === "auto") return { kind: "drop" };
  const workspaceId = armed.target === "unassigned" ? null : armed.target;
  // Already where it would land on its own: keep it automatic, so it follows its project or section later.
  if (workspaceForThread(thread, state, threads) === workspaceId) return { kind: "drop" };
  return { kind: "assign", threadId: thread.id, workspaceId };
}
