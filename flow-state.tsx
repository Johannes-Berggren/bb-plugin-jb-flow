// The window's one copy of the plugin state, shared by every component, plus
// small helpers (error text, project chips) that read it.
import { useCallback, useEffect, useState } from "react";
import { useRealtime, useRpc, useRealtimeConnectionState } from "@get-bb/plugin-sdk/app";
import type { PluginSidebarProject } from "@get-bb/plugin-sdk/app";
import type { FlowState, rpcContract } from "./server";
const DAY_MS = 86_400_000;

// --- shared state -------------------------------------------------------------

// One store for every component in this window: the list, header strip, PR
// tab and snooze header all used to fetch the full state on each change.
type FlowRpc = ReturnType<typeof useRpc<typeof rpcContract>>;
export let flowState: FlowState | null = null;
type Snapshot = { state: FlowState | null; syncedAt: number | null; stale: boolean };
let snapshot: Snapshot = { state: null, syncedAt: null, stale: false };
const flowListeners = new Set<(next: Snapshot) => void>();
function publish(next: Snapshot) {
  snapshot = next;
  for (const listener of flowListeners) listener(next);
}
let flowScheduled = false;
let flowInflight = false;
let flowAgain = false;

// Bumped by forgetFlowState, so a fetch scheduled or in flight before it is dropped.
let flowGeneration = 0;

/** Forget the cached state and drop fetches in flight (tests, so one case doesn't see the last one's state). */
export function forgetFlowState() {
  flowGeneration += 1;
  flowState = null;
  snapshot = { state: null, syncedAt: null, stale: false };
  flowScheduled = false;
  flowInflight = false;
  flowAgain = false;
  projectNaming = { projectShortNames: {}, stripProjectPrefixes: [] };
}

function refetchFlowState(rpc: FlowRpc) {
  // Coalesce: every subscribed component hears the same realtime event.
  if (flowScheduled) return;
  flowScheduled = true;
  const generation = flowGeneration;
  setTimeout(() => {
    if (generation !== flowGeneration) return;
    flowScheduled = false;
    fetchFlowState(rpc);
  }, 0);
}

function fetchFlowState(rpc: FlowRpc) {
  if (flowInflight) {
    flowAgain = true;
    return;
  }
  flowInflight = true;
  const generation = flowGeneration;
  rpc
    .call("state_get", null)
    .then((next) => {
      if (generation !== flowGeneration) return;
      projectNaming = next;
      flowState = next;
      publish({ state: next, syncedAt: Date.now(), stale: false });
    }, () => {
      if (generation === flowGeneration) publish({ ...snapshot, stale: true });
    })
    .finally(() => {
      if (generation !== flowGeneration) return;
      flowInflight = false;
      if (flowAgain) {
        flowAgain = false;
        fetchFlowState(rpc);
      }
    });
}

export function useFlowState() {
  const rpc = useRpc<typeof rpcContract>();
  const connection = useRealtimeConnectionState();
  const [current, setState] = useState(snapshot);
  useEffect(() => {
    flowListeners.add(setState);
    if (flowState === null) refetchFlowState(rpc);
    else setState(snapshot);
    return () => {
      flowListeners.delete(setState);
    };
  }, [rpc]);
  const refetch = useCallback(() => refetchFlowState(rpc), [rpc]);
  useRealtime("jb-flow-changed", refetch);
  useEffect(() => {
    if (connection === "connected") refetchFlowState(rpc);
    else if (!snapshot.stale) publish({ ...snapshot, stale: true });
  }, [connection, rpc]);
  return { rpc, ...current, connection, refetch };
}

export function errorText(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

// --- lanes --------------------------------------------------------------------

// --- project chips ------------------------------------------------------------

let projectNaming: Pick<FlowState, "projectShortNames" | "stripProjectPrefixes"> = {
  projectShortNames: {}, stripProjectPrefixes: [],
};

function shortProjectName(name: string): string {
  const known = projectNaming.projectShortNames[name];
  if (known) return known;
  const prefix = projectNaming.stripProjectPrefixes.find((candidate) => name.startsWith(candidate));
  return (prefix ? name.slice(prefix.length) : name).slice(0, 10);
}

export function ProjectChip({
  project,
}: {
  project: PluginSidebarProject | undefined;
}) {
  if (project === undefined || project.isPersonal) return null;
  return (
    <span
      className="jf-project-chip"
      title={project.name}
    >
      {shortProjectName(project.name)}
    </span>
  );
}
