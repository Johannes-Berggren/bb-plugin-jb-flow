// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import { createFakePluginHost, makeMessageDispatchHookContext, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { createWorkspaceStorage } from "./workspace-storage";
import { withWorkspaceMcp } from "./workspace-mcp";
import { exampleWorkspaces } from "./workspaces.fixtures";

const [a, b] = exampleWorkspaces([{ id: "a", name: "acme-app" }, { id: "b", name: "globex-web" }]);
const acme = { ...a!, mcpConnectionIds: ["one"] };
const globex = { ...b!, mcpConnectionIds: ["two"], sectionIds: ["ops"] };
const active = { workspaces: true, workspaceMcp: true };
const thread = (id: string, projectId: string, parentThreadId: string | null = null, sectionId: string | null = null) =>
  makeThreadResponse({ id, projectId, parentThreadId, sectionId });
const dispose: Array<() => Promise<void>> = [];
afterEach(async () => { for (const stop of dispose.splice(0)) await stop(); });

async function setup(enabled = true) {
  const threads = [thread("t1", "a"), thread("t2", "b"), thread("personal", "other"), thread("child", "a", "personal")];
  const switches = new Map<string, "on" | "off">();
  const writes: string[] = [];
  const connections = ["one", "two", "shared", "project", "custom"].map(id => ({
    id, slug: id, name: id.toUpperCase(), enabled: id === "shared", url: "private", headerNames: ["private"],
    homeProjectId: id === "project" ? "a" : null, projects: id === "custom" ? [{ projectId: "b", enabled: true }] : [],
  }));
  const failure = { read: false, write: false };
  const { bb, harness } = createFakePluginHost({
    sdk: {
      projects: { list: async () => [] },
      threads: {
        list: async () => threads,
        get: async ({ threadId }: { threadId: string }) => threads.find(t => t.id === threadId)!,
      },
      plugins: {
        callRpc: async ({ pluginId, method, input, outputSchema }: {
          pluginId: string; method: string; input: { threadId: string; connection: string; override: "on" | null };
          outputSchema: { parse(data: unknown): unknown };
        }) => {
          expect(pluginId).toBe("bb--mcp-gateway");
          if (failure.read) throw new Error("private upstream details");
          if (method === "connections.list") return outputSchema.parse({ connections });
          const { threadId, connection, override } = input;
          if (method === "access.thread") return outputSchema.parse({
            threadId, connections: connections.filter(c => c.homeProjectId !== "elsewhere").map(c => {
              const override = switches.get(threadId + "/" + c.id) ?? null;
              return { ...c, override, on: override === null ? c.enabled : override === "on" };
            }),
          });
          if (method !== "access.setThread") throw new Error(method);
          const key = threadId + "/" + connection;
          writes.push(key + "=" + override);
          if (override === null) switches.delete(key);
          else switches.set(key, override);
          if (failure.write) throw new Error("reply lost");
          return outputSchema.parse({ connection: { id: connection } });
        },
      },
    } as never,
  });
  dispose.push(() => harness.lifecycle.dispose());
  await bb.storage.kv.set("workspaces", [a, b]);
  const store = await withWorkspaceMcp(bb, createWorkspaceStorage(bb, () => {}), { ...active, workspaceMcp: enabled });
  const dispatch = (t: ReturnType<typeof thread>) =>
    harness.registrations.hooks["message.dispatch"]!(makeMessageDispatchHookContext({ thread: t }));
  return { bb, store, harness, threads, switches, writes, dispatch, failure, connections };
}

it("does nothing by default, even through the CLI storage path and dispatch hook", async () => {
  const { store, harness, threads, dispatch } = await setup(false);
  await store.save(a!);
  await store.assign("personal", "acme", false);
  await expect(store.save(acme)).rejects.toThrow("Enable");
  expect(await dispatch(threads[0]!)).toEqual({ action: "proceed" });
  expect(harness.inspection.sdk.callsTo("plugins.callRpc")).toHaveLength(0);
});

it("moves a whole family across providers, gives No workspace nothing and leaves other projects alone", async () => {
  const { store, threads, switches, writes, dispatch } = await setup();
  threads[0]!.providerId = "codex";
  threads[1]!.providerId = "claude-code";
  await store.save(acme);
  await store.save(globex);
  expect([...switches.keys()].sort()).toEqual(["t1/one", "t2/two"]);
  await store.assign("personal", "acme", false);
  expect([...switches.keys()].sort()).toEqual(["child/one", "personal/one", "t1/one", "t2/two"]);
  writes.length = 0;
  await store.assign("personal", "globex", false);
  for (const id of ["personal", "child"]) {
    expect(writes.filter(w => w.startsWith(id))).toEqual([id + "/one=null", id + "/two=on"]);
  }
  await store.assign("child", null, false);
  expect(switches.has("child/two")).toBe(false);
  await store.assign("personal", null, true);
  expect(switches.has("personal/two")).toBe(false);
  await store.save({ ...a!, name: "Renamed" }); // legacy client
  expect(switches.has("t1/one")).toBe(true);
  const moved = thread("t1", "a", null, "ops");
  expect(await dispatch(moved)).toEqual({ action: "proceed" });
  expect(switches.has("t1/one")).toBe(false);
  expect(switches.get("t1/two")).toBe("on");
  writes.length = 0;
  await dispatch(moved);
  expect(writes).toEqual([]);
});

it("checks first dispatch, creation, archive, restore, workspace removal and settings cleanup", async () => {
  const { store, switches, harness, threads, dispatch } = await setup();
  await store.save(acme);
  const fresh = thread("new", "a");
  threads.push(fresh);
  expect(await dispatch(fresh)).toEqual({ action: "proceed" });
  expect(switches.has("new/one")).toBe(true);
  await harness.behavior.emitThreadEvent("thread.archived", { thread: fresh });
  expect(switches.has("new/one")).toBe(false);
  await harness.behavior.emitThreadEvent("thread.unarchived", { thread: fresh });
  expect(switches.has("new/one")).toBe(true);
  await store.settingsChanged({ ...active, workspaces: false });
  expect(switches.size).toBe(0);
  await store.settingsChanged(active);
  expect(switches.size).toBe(2);
  await store.remove(acme.id);
  expect(switches.size).toBe(0);
  const later = thread("later", "b");
  await store.save(globex);
  await harness.behavior.emitThreadEvent("thread.created", { thread: later });
  expect(switches.has("later/two")).toBe(true);
});

it("redacts connection details, refuses unsafe selections and preserves manual switches", async () => {
  const { store, switches, writes, failure } = await setup();
  const catalog = await store.catalog(false);
  expect(JSON.stringify(catalog)).not.toContain("private");
  for (const id of ["shared", "project", "custom", "unknown"]) {
    await expect(store.save({ ...acme, mcpConnectionIds: [id] })).rejects.toThrow("default-off");
  }
  switches.set("t1/one", "off");
  switches.set("t2/two", "on");
  await store.save(acme);
  await store.save(globex);
  await store.settingsChanged({ ...active, workspaceMcp: false });
  expect(writes).toEqual([]);
  await store.settingsChanged(active);
  failure.read = true;
  const error = await store.catalog(false);
  expect(error.error).toContain("experiments");
  expect(JSON.stringify(error)).not.toContain("private");
});

it("recovers a lost grant reply on reload and refuses to run with stale access after a failed move", async () => {
  const { store, harness, switches, failure, threads, dispatch } = await setup();
  failure.write = true;
  await store.save(acme);
  expect((await store.catalog(false)).error).toContain("out of sync");
  failure.read = true;
  await store.assign("t1", null, false);
  expect(await dispatch(threads[0]!)).toMatchObject({ action: "reject" });
  expect(switches.get("t1/one")).toBe("on");
  failure.read = failure.write = false;
  const next = await harness.lifecycle.reload(async bb => {
    await withWorkspaceMcp(bb, createWorkspaceStorage(bb, () => {}), active);
  });
  dispose.push(() => next.harness.lifecycle.dispose());
  const service = next.harness.behavior.runService("workspace-mcp");
  await vi.waitFor(() => expect(switches.size).toBe(0));
  service.controller.abort();
  await service.done;
  expect(switches.size).toBe(0);
});

it("queues dispatch during a move and asks BB to retry after the grants change", async () => {
  const { store, harness, threads, dispatch, switches } = await setup();
  await store.save(acme);
  await store.save(globex);
  const moving = store.assign("t1", globex.id, false);
  expect(await dispatch(threads[0]!)).toMatchObject({ action: "wait" });
  await moving;
  expect(harness.inspection.recheckCount).toBe(1);
  expect(await dispatch(threads[0]!)).toEqual({ action: "proceed" });
  expect(switches.has("t1/one")).toBe(false);
  expect(switches.has("t1/two")).toBe(true);
});

it("retries cleanup after an outage without holding unrelated sends while disabled", async () => {
  const { store, failure, switches, threads, dispatch } = await setup();
  await store.save(acme);
  failure.read = true;
  await store.settingsChanged({ ...active, workspaceMcp: false });
  expect(await dispatch(threads[1]!)).toEqual({ action: "proceed" });
  failure.read = false;
  expect(await dispatch(threads[0]!)).toEqual({ action: "proceed" });
  expect(switches.size).toBe(0);
});

it("remembers a hidden grant if the connection changes home, then clears it when visible", async () => {
  const { store, connections, switches } = await setup();
  await store.save(acme);
  connections[0]!.homeProjectId = "elsewhere";
  await store.remove(acme.id);
  expect((await store.catalog(false)).error).toContain("out of sync");
  connections[0]!.homeProjectId = null;
  expect((await store.catalog(true)).error).toBeNull();
  expect(switches.size).toBe(0);
});

it("follows a parent's section change without any workspace edits", async () => {
  const { store, harness, threads, switches } = await setup();
  await store.save(globex);
  const parent = threads[2]!;
  parent.sectionId = "ops";
  await harness.behavior.emitThreadEvent("experimental_thread.events", { thread: parent, sequence: 1 });
  expect(switches.get("personal/two")).toBe("on");
  expect(switches.get("child/two")).toBe("on");
});
