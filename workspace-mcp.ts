import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { listThreadPages } from "./thread-list";
import type { createWorkspaceStorage } from "./workspace-storage";
import { workspaceForThread, type WorkspaceState, type WorkspaceThread } from "./workspaces";

// Keep the gateway boundary small. In particular, never forward URLs, headers,
// sign-in data or upstream error messages to the client, storage or log.
const gateway = "bb--mcp-gateway";
const catalogSchema = z.object({
  connections: z.array(z.object({
    id: z.string(), name: z.string(), slug: z.string(), enabled: z.boolean(),
    homeProjectId: z.string().nullable(), projects: z.array(z.object({ projectId: z.string() })),
  })),
});
const accessSchema = z.object({
  threadId: z.string(),
  connections: z.array(z.object({
    id: z.string(), enabled: z.boolean(), on: z.boolean(),
    homeProjectId: z.string().nullable(), override: z.enum(["on", "off"]).nullable(),
  })),
});
const changedSchema = z.object({ connection: z.object({ id: z.string() }) });
const prefix = "workspace-mcp:";
const unavailable = "Check that MCP connections is enabled in BB’s experiments, then retry.";
const incomplete = "MCP access is out of sync. Check the connections in Settings → JB Flow → Workspaces and retry.";
type Store = ReturnType<typeof createWorkspaceStorage>;
type Settings = { workspaces: boolean; workspaceMcp: boolean };
const enabled = (s: Settings) => s.workspaces && s.workspaceMcp;

function gatewayClient(bb: BbPluginApi) {
  const lifetime = new AbortController();
  bb.onDispose(() => lifetime.abort());
  function call<T>(method: string, input: Record<string, string | null> | null, outputSchema: z.ZodType<T>) {
    return bb.sdk.plugins.callRpc({
      pluginId: gateway, method, input, outputSchema,
      signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(3000)]),
    });
  }
  return {
    async list() {
      const { connections } = await call("connections.list", null, catalogSchema);
      return connections.map(({ id, slug, name, enabled, homeProjectId, projects }) => ({
        id, slug, name,
        unavailable: homeProjectId !== null ? "Project only" : enabled ? "On by default" :
          projects.length ? "Project overrides" : null,
      }));
    },
    async access(threadId: string) {
      const result = await call("access.thread", { threadId }, accessSchema);
      if (result.threadId !== threadId) throw new Error(incomplete);
      return new Map(result.connections.map(row => [row.id, row]));
    },
    async set(threadId: string, connection: string, override: "on" | null) {
      const result = await call("access.setThread", { threadId, connection, override }, changedSchema);
      if (result.connection.id !== connection) throw new Error(incomplete);
    },
  };
}

/**
 * Project membership is a default in the workspace resolver. Materialize only
 * thread grants in BB: a new thread in a shared project must start with no
 * access until its section, ancestry and explicit assignment are known.
 */
export async function withWorkspaceMcp(bb: BbPluginApi, store: Store, settings: Settings) {
  const client = gatewayClient(bb);
  const kv = bb.storage.kv;
  let active = enabled(settings);
  let state: WorkspaceState | null = null;
  let warning: string | null = null;
  let sections = new Map<string, string | null>();
  let previousTargets = new Map<string, string[]>();
  const owned = new Map<string, Set<string>>();
  for (const key of await kv.list(prefix)) {
    const values = z.array(z.string()).parse(await kv.get(key));
    owned.set(key.slice(prefix.length), new Set(values));
  }
  // Serialize workspace edits, lifecycle updates and admission. A dispatch
  // never waits for a whole fleet sync inside BB's server-wide dispatch lock.
  let pending = Promise.resolve();
  let busy = 0;
  let recheck = false;
  function serial<T>(work: () => Promise<T>) {
    busy++;
    const result = pending.then(work).finally(() => {
      if (--busy === 0 && recheck) {
        recheck = false;
        void bb.experimental_hooks.recheck("message.dispatch").catch(warn);
      }
    });
    pending = result.then(() => {}, () => {});
    return result;
  }
  function warn() {
    if (!warning) bb.log.warn(incomplete);
    warning = incomplete;
  }
  async function remember(threadId: string, ids: Set<string>) {
    if (ids.size) {
      await kv.set(prefix + threadId, [...ids]);
      owned.set(threadId, ids);
    } else {
      await kv.delete(prefix + threadId);
      owned.delete(threadId);
    }
  }
  function selection(thread: WorkspaceThread, threads: WorkspaceThread[]) {
    if (!state || !active) return [];
    const workspaceId = workspaceForThread(thread, state, threads);
    return state.workspaces.find(w => w.id === workspaceId)?.mcpConnectionIds ?? [];
  }
  async function apply(threadId: string, wanted: string[], eligible?: Set<string>) {
    const previous = owned.get(threadId);
    if (!previous && !wanted.length) return;
    const access = await client.access(threadId);
    const next = new Set(previous);
    // A connection narrowed to another project disappears from access.thread,
    // even if its old thread override is still stored. Keep the journal until
    // BB confirms that it was removed or the override is visible again.
    let hidden = false;
    // Revoke before granting. A manual off always wins. Never reset a switch
    // we didn't write, even if it already matched the desired grant.
    for (const id of next) {
      const row = access.get(id);
      if (!row && (await client.list()).some(c => c.id === id)) {
        hidden = true;
        continue;
      }
      if (row?.override !== "on") next.delete(id);
      else if (!wanted.includes(id)) {
        await client.set(threadId, id, null);
        next.delete(id);
      }
    }
    if (previous && next.size !== previous.size) await remember(threadId, next);
    if (hidden) throw new Error(incomplete);
    for (const id of new Set(wanted)) {
      const row = access.get(id);
      if (!row || row.enabled || row.homeProjectId !== null || (eligible && !eligible.has(id)))
        throw new Error(incomplete);
      if (row.override !== null || row.on) continue;
      // A project override may have been added in BB since the workspace
      // was saved. Never supersede it with a new thread grant.
      if (!eligible) eligible = await eligibleIds();
      if (!eligible.has(id)) throw new Error(incomplete);
      // Journal before calling BB. A crash between the write and reply must
      // not leave an untracked grant after a move or restart.
      await remember(threadId, new Set([...(owned.get(threadId) ?? []), id]));
      await client.set(threadId, id, "on");
    }
  }
  async function eligibleIds() {
    return new Set((await client.list()).filter(c => !c.unavailable).map(c => c.id));
  }
  async function syncAll(force = true) {
    state = active ? await store.read() : null;
    if (!state?.workspaces.some(w => w.mcpConnectionIds?.length)) state = null;
    const verify = force || warning !== null;
    warning = null;
    if (!state && !owned.size) {
      previousTargets.clear();
      sections.clear();
      return;
    }
    try {
      const threads = state ? await listThreadPages(bb, { archived: false, includeHidden: true }) : [];
      sections = new Map(threads.map(t => [t.id, t.sectionId]));
      const desired = new Map(threads.map(t => [t.id, selection(t, threads)]));
      const eligible = state ? await eligibleIds() : undefined;
      // Include formerly granted threads, even if now archived. An error on
      // one must not leave the rest with stale access.
      for (const threadId of new Set([...owned.keys(), ...desired.keys()])) {
        const wanted = desired.get(threadId) ?? [];
        const before = previousTargets.get(threadId);
        if (!verify && before && before.length === wanted.length && before.every(id => wanted.includes(id))) continue;
        try { await apply(threadId, wanted, eligible); }
        catch { warn(); }
      }
      previousTargets = desired;
    } catch { warn(); }
  }
  async function syncOne(thread: WorkspaceThread) {
    if (!state && !owned.has(thread.id)) return;
    const chain = [thread];
    let parent = thread.parentThreadId;
    while (state && parent && !chain.some(t => t.id === parent)) {
      const row = await bb.sdk.threads.get({ threadId: parent });
      chain.push(row);
      parent = row.parentThreadId;
    }
    const wanted = selection(thread, chain);
    await apply(thread.id, wanted);
    sections.set(thread.id, thread.sectionId);
    previousTargets.set(thread.id, wanted);
  }
  function background(work: () => Promise<void>) {
    return serial(work).catch(warn);
  }
  bb.experimental_hooks.on("message.dispatch", async ({ thread }) => {
    // When the setting is off, the only work left is clearing any of our
    // grants that survived an earlier gateway outage.
    if (!active && !owned.has(thread.id)) return { action: "proceed" };
    if (!state && !owned.size && !busy) return { action: "proceed" };
    if (busy) {
      recheck = true;
      return { action: "wait", reason: "Updating workspace MCP access" };
    }
    try {
      await serial(() => syncOne(thread));
      return { action: "proceed" };
    } catch {
      warn();
      return active ? { action: "reject", message: incomplete } : { action: "proceed" };
    }
  });
  for (const event of ["thread.created", "thread.unarchived"] as const) {
    bb.events.on(event, ({ thread }) => {
      if ((active && state) || owned.has(thread.id)) return background(() => syncOne(thread));
    });
  }
  // A section move may change the inherited workspace of a whole family.
  bb.events.on("experimental_thread.events", ({ thread }) => {
    if (active && state && sections.has(thread.id) && sections.get(thread.id) !== thread.sectionId)
      return background(() => syncAll(false));
  });
  bb.events.on("experimental_thread.parentChanged", () => {
    if (active && state) return background(() => syncAll(false));
  });
  bb.events.on("thread.archived", ({ thread }) => {
    sections.delete(thread.id);
    previousTargets.delete(thread.id);
    if (active || owned.has(thread.id)) return background(() => apply(thread.id, []));
  });
  bb.events.on("thread.deleted", ({ thread }) => {
    sections.delete(thread.id);
    previousTargets.delete(thread.id);
    if (active || owned.has(thread.id)) return background(async () => {
      if (owned.has(thread.id)) await remember(thread.id, new Set());
    });
  });

  // Start the gateway scan only after BB has installed all plugin routes.
  if (active) {
    const saved = await store.read();
    if (saved.workspaces.some(w => w.mcpConnectionIds?.length)) state = saved;
  }
  bb.background.service("workspace-mcp", {
    async start(signal) {
      if (!signal.aborted && (active || owned.size)) await background(syncAll);
      if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
    },
  });
  return {
    ...store,
    settingsChanged(next: Settings) {
      if (active === enabled(next)) return;
      active = enabled(next);
      return background(syncAll);
    },
    async catalog(retry: boolean) {
      if (!active) return { error: "Enable Workspaces and Workspace MCP connections first.", connections: [] };
      try {
        if (retry) await serial(syncAll);
        return { connections: await client.list(), error: warning };
      } catch {
        return { error: unavailable, connections: [] };
      }
    },
    save(input: Parameters<Store["save"]>[0]) {
      return serial(async () => {
        if (input.mcpConnectionIds !== undefined) {
          const current = (await store.read()).workspaces.find(w => w.id === input.id)?.mcpConnectionIds ?? [];
          const added = input.mcpConnectionIds.filter(id => !current.includes(id));
          if (!active && (added.length || current.some(id => !input.mcpConnectionIds?.includes(id))))
            throw new Error("Enable Workspace MCP connections first.");
          if (added.length) {
            const connections = await client.list().catch(() => { throw new Error(unavailable); });
            if (added.some(id => !connections.some(c => c.id === id && !c.unavailable)))
              throw new Error("Choose a global, default-off MCP connection without project overrides.");
          }
        }
        const saved = await store.save(input);
        if (active || owned.size) await syncAll(false);
        return saved;
      });
    },
    assign(...args: Parameters<Store["assign"]>) {
      return serial(async () => {
        await store.assign(...args);
        if (active || owned.size) await syncAll(false);
      });
    },
    remove(id: string) {
      return serial(async () => {
        await store.remove(id);
        if (active || owned.size) await syncAll(false);
      });
    },
  };
}
