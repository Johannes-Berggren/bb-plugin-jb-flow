import assert from "node:assert/strict";
import { test } from "node:test";
import { ASSIGN_WINDOW_MS, newThreadWorkspace, resolveAssignment } from "./new-thread-workspace-model.ts";
import type { Workspace, WorkspaceState } from "./workspaces.ts";

const workspace = (id: string, projectIds: string[] = []): Workspace => ({
  id,
  name: id,
  projectIds,
  sectionIds: [],
  pluginIds: [],
  sectionOrder: [],
});
const state: WorkspaceState = { workspaces: [workspace("web", ["proj_web"]), workspace("ops")], threadWorkspaces: {} };
const thread = (id: string, createdAt: number, extra: Partial<{ projectId: string; parentThreadId: string | null }> = {}) => ({
  id,
  projectId: "proj_personal",
  sectionId: null,
  parentThreadId: null,
  createdAt,
  ...extra,
});

test("the composer follows the tab in view until you pick one", () => {
  assert.equal(newThreadWorkspace(null, "ops", state), "ops");
  assert.equal(newThreadWorkspace(null, null, state), "auto");
  assert.equal(newThreadWorkspace(null, "unassigned", state), "unassigned");
  assert.equal(newThreadWorkspace("web", "ops", state), "web");
  assert.equal(newThreadWorkspace("auto", "ops", state), "auto");
});

test("a removed workspace falls back to the tab, then to automatic", () => {
  assert.equal(newThreadWorkspace("gone", "ops", state), "ops");
  assert.equal(newThreadWorkspace("gone", "also-gone", state), "auto");
});

test("the new thread is assigned once it opens", () => {
  const armed = { target: "ops", at: 1_000_000 };
  assert.deepEqual(resolveAssignment(armed, null, [], state, 1_000_100), { kind: "wait" });
  assert.deepEqual(resolveAssignment(armed, "thr_new", [], state, 1_000_100), { kind: "wait" });
  assert.deepEqual(resolveAssignment(armed, "thr_new", [thread("thr_new", 999_900)], state, 1_000_100), {
    kind: "assign",
    threadId: "thr_new",
    workspaceId: "ops",
  });
  assert.deepEqual(
    resolveAssignment({ target: "unassigned", at: 1_000_000 }, "thr_new", [thread("thr_new", 1_000_050, { projectId: "proj_web" })], state, 1_000_100),
    { kind: "assign", threadId: "thr_new", workspaceId: null },
  );
});

test("an older or child thread opened right after sending is never moved", () => {
  const armed = { target: "ops", at: 1_000_000 };
  assert.deepEqual(resolveAssignment(armed, "thr_old", [thread("thr_old", 100)], state, 1_000_100), { kind: "wait" });
  assert.deepEqual(
    resolveAssignment(armed, "thr_child", [thread("thr_child", 1_000_050, { parentThreadId: "thr_old" })], state, 1_000_100),
    { kind: "wait" },
  );
});

test("automatic, an unchanged workspace or a closed window leave the thread alone", () => {
  const fresh = [thread("thr_new", 1_000_050, { projectId: "proj_web" })];
  assert.deepEqual(resolveAssignment({ target: "auto", at: 1_000_000 }, "thr_new", fresh, state, 1_000_100), { kind: "drop" });
  assert.deepEqual(resolveAssignment({ target: "web", at: 1_000_000 }, "thr_new", fresh, state, 1_000_100), { kind: "drop" });
  assert.deepEqual(resolveAssignment({ target: "ops", at: 1_000_000 }, "thr_new", fresh, state, 1_000_000 + ASSIGN_WINDOW_MS + 1), { kind: "drop" });
});
