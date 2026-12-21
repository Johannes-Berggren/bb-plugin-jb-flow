// One bounded window per run, shared by the sidebar and dashboard.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { listLiveThreads } from "./thread-list.ts";

export const INTERVAL_MS = 5_000;
export const INTERVALS = 36;
export const QUIET_MS = 15 * 60_000;

export type Running = { since: number; lastEventAt: number; samples?: Array<{ at: number; count: number }> };

/** Only occupied intervals are stored. Startup and reconnect gaps never invent activity. */
export function recordEvent(run: Running, now: number) {
  const at = Math.floor(now / INTERVAL_MS) * INTERVAL_MS;
  const samples = run.samples ??= [];
  if (samples.length && samples.at(-1)!.at > at) samples.length = 0;
  while (samples.length && samples[0]!.at <= at - INTERVALS * INTERVAL_MS) samples.shift();
  const last = samples.at(-1);
  if (last && last.at === at) last.count++;
  else samples.push({ at, count: 1 });
  run.lastEventAt = now;
}

export function createActivity(bb: BbPluginApi, changed: () => void) {
  const running = new Map<string, Running>();
  let stoppedDuringLoad: Set<string> | undefined = new Set();
  let publishTimer: ReturnType<typeof setTimeout> | null = null;
  // Event bursts are frequent; notify the UI once per chart interval.
  const publish = () => {
    publishTimer ??= setTimeout(() => {
      publishTimer = null;
      changed();
    }, INTERVAL_MS);
  };
  bb.onDispose(() => {
    if (publishTimer) clearTimeout(publishTimer);
  });

  bb.events.on("thread.active", ({ thread }) => {
    if (!running.has(thread.id)) running.set(thread.id, { since: Date.now(), lastEventAt: Date.now() });
    changed();
  });
  bb.events.on("experimental_thread.events", ({ thread }) => {
    const entry = running.get(thread.id);
    if (entry) {
      const wasQuiet = Date.now() - entry.lastEventAt > QUIET_MS;
      recordEvent(entry, Date.now());
      if (wasQuiet) changed();
      else publish();
    }
  });
  const stop = ({ thread }: { thread: { id: string } }) => {
    stoppedDuringLoad?.add(thread.id);
    if (running.delete(thread.id)) changed();
  };
  bb.events.on("thread.idle", stop);
  bb.events.on("thread.failed", stop);
  bb.events.on("thread.archived", stop);

  // Threads already running when the plugin loads: best-effort start times.
  void listLiveThreads(bb)
    .then((threads) => {
      for (const thread of threads) {
        if (!stoppedDuringLoad?.has(thread.id) && !running.has(thread.id) && thread.archivedAt === null && (thread.status === "active" || thread.status === "starting")) {
          running.set(thread.id, { since: thread.updatedAt, lastEventAt: thread.updatedAt });
        }
      }
      changed();
    })
    .catch(() => undefined)
    .finally(() => { stoppedDuringLoad = undefined; });

  return {
    snapshot: (): Record<string, Running> => Object.fromEntries([...running].map(([id, run]) => [id, structuredClone(run)])),
  };
}
