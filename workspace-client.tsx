import { useCallback, useEffect, useSyncExternalStore } from "react";
import { toast } from "sonner";
import { useRealtime, useRealtimeConnectionState, useRpc } from "@get-bb/plugin-sdk/app";
import type { BbNavigate, PluginSidebarProject, PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "./server";
import { sidebarView, sortOverride } from "./sidebar-view";
import { EMPTY_WORKSPACES, inWorkspace, type WorkspaceState } from "./workspaces";

type Snapshot = { state: WorkspaceState; ready: boolean; error: string | null };
let snapshot: Snapshot = { state: EMPTY_WORKSPACES, ready: false, error: null };
const listeners = new Set<() => void>();
let inflight: Promise<void> | null = null;
let again = false;
// Bumped by forgetWorkspaces, so a fetch in flight before it is dropped.
let generation = 0;

/** Forget the loaded workspaces and drop a fetch in flight (tests, so one case doesn't see the last one's). */
export function forgetWorkspaces() {
  generation += 1;
  snapshot = { state: EMPTY_WORKSPACES, ready: false, error: null };
  inflight = null;
  again = false;
}
function publish(next: Snapshot) {
  snapshot = next;
  for (const listener of listeners) listener();
}
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

export function useWorkspaces() {
  const rpc = useRpc<typeof rpcContract>();
  const connection = useRealtimeConnectionState();
  const current = useSyncExternalStore(subscribe, () => snapshot);
  const refresh = useCallback((): Promise<void> => {
    if (inflight) {
      again = true;
      return inflight;
    }
    const started = generation;
    inflight = rpc
      .call("workspaces_get", null)
      .then(
        (state) => {
          if (started === generation) publish({ state, ready: true, error: null });
        },
        (cause: unknown) => {
          if (started === generation)
            publish({ ...snapshot, error: cause instanceof Error ? cause.message : String(cause) });
        },
      )
      .finally(() => {
        if (started !== generation) return;
        inflight = null;
        if (again) {
          again = false;
          void refresh();
        }
      });
    return inflight;
  }, [rpc]);
  useEffect(() => {
    if (!snapshot.ready) void refresh();
  }, [refresh]);
  useRealtime("jb-flow-changed", () => {
    void refresh();
  });
  useEffect(() => {
    if (connection === "connected") void refresh();
  }, [connection, refresh]);
  return { ...current, rpc, refresh };
}

const selectionListeners = new Set<() => void>();
let selection: string | null = null;
try {
  selection = sessionStorage.getItem("jb-flow-workspace");
} catch {
  /* Storage can be unavailable in private windows. */
}
export function selectWorkspace(id: string | null) {
  selection = id;
  try {
    if (id === null) sessionStorage.removeItem("jb-flow-workspace");
    else sessionStorage.setItem("jb-flow-workspace", id);
  } catch {
    /* Keep the in-memory selection. */
  }
  for (const listener of selectionListeners) listener();
}
// The Workspaces setting (off by default). While off, everything behaves as
// "All": no filtering anywhere, whatever was selected before.
let workspacesEnabled = false;
export function setWorkspacesEnabled(enabled: boolean) {
  if (workspacesEnabled === enabled) return;
  workspacesEnabled = enabled;
  for (const listener of selectionListeners) listener();
}
export function useSelectedWorkspace() {
  return useSyncExternalStore(
    (listener) => {
      selectionListeners.add(listener);
      return () => {
        selectionListeners.delete(listener);
      };
    },
    () => (workspacesEnabled ? selection : null),
  );
}
/**
 * The selected workspace tab outside React (commands, window events): null for All,
 * while the Workspaces setting is off, or when the tab's workspace no longer exists.
 */
export function currentWorkspaceTab(): string | null {
  const selected = workspacesEnabled ? selection : null;
  if (selected === null || selected === "unassigned" || !snapshot.ready) return selected;
  return snapshot.state.workspaces.some((workspace) => workspace.id === selected) ? selected : null;
}

/** Which tab to walk and, if set, its order for sibling subthreads in Now. */
export function currentQueueScope() {
  const workspaceId = currentWorkspaceTab();
  const createdRowOrder = sortOverride(sidebarView(workspaceId).sort);
  return createdRowOrder === undefined ? { workspaceId } : { workspaceId, createdRowOrder };
}

/**
 * "Open the next thread that needs me", in the workspace tab you're in, as the
 * composer's Next in Now does. Says so when that tab has nothing left.
 */
export async function openNextNeedsMe(
  rpc: Pick<ReturnType<typeof useRpc<typeof rpcContract>>, "call">,
  archiveThreadId: string | null,
): Promise<string | null> {
  const scope = currentQueueScope();
  const { opened } = await rpc.call("next_needs_me", { archiveThreadId, ...scope });
  if (opened === null) {
    const { workspaceId } = scope;
    const name =
      workspaceId === "unassigned"
        ? "No workspace"
        : (snapshot.state.workspaces.find((workspace) => workspace.id === workspaceId)?.name ?? null);
    toast(name ? `You’re all caught up in ${name}.` : "You’re all caught up.");
  }
  return opened;
}

export function rememberWorkspaceThread(workspaceId: string | null, threadId: string) {
  try {
    sessionStorage.setItem(`jb-flow-workspace-last:${workspaceId ?? "all"}`, threadId);
  } catch {
    /* Navigation works without persistence. */
  }
}
export function lastWorkspaceThread(workspaceId: string | null): string | null {
  try {
    return sessionStorage.getItem(`jb-flow-workspace-last:${workspaceId ?? "all"}`);
  } catch {
    return null;
  }
}

/**
 * Selects a workspace and lands somewhere useful in it: the thread you last had
 * open there, otherwise a new thread in its first project. The top bar and the
 * palette both switch this way.
 */
export function switchWorkspace(
  id: string | null,
  {
    state,
    threads,
    projects,
    currentThreadId,
    navigate,
  }: {
    state: WorkspaceState;
    threads: readonly PluginSidebarThread[];
    projects: readonly Pick<PluginSidebarProject, "id">[];
    currentThreadId: string | null;
    navigate: Pick<BbNavigate, "toThread" | "toCompose">;
  },
) {
  if (currentThreadId) rememberWorkspaceThread(workspacesEnabled ? selection : null, currentThreadId);
  selectWorkspace(id);
  const last = lastWorkspaceThread(id);
  const thread = threads.find(
    (thread) =>
      thread.id === last &&
      !thread.isArchived &&
      !thread.isHidden &&
      inWorkspace(thread, id, state, threads),
  );
  if (thread) {
    navigate.toThread(thread.id);
    return;
  }
  const workspace = state.workspaces.find((workspace) => workspace.id === id);
  const projectId = workspace?.projectIds.find((projectId) =>
    projects.some((project) => project.id === projectId),
  );
  navigate.toCompose({ ...(projectId ? { projectId } : {}), focusPrompt: true });
}
