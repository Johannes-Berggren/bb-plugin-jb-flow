import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { exampleWorkspaces } from "./workspaces.fixtures";
import { cleanup, fireEvent, waitFor } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type {
  ExperimentalSidebarNavigationItem,
  PluginSidebarThread,
} from "@get-bb/plugin-sdk/app";
import { mountWorkspaceTopBar, WORKSPACE_BAR_EVENT } from "./workspace-topbar";
import { selectWorkspace, setWorkspacesEnabled } from "./workspace-client";

const projects = [
  {
    id: "h",
    name: "acme-app",
    isPersonal: false,
    href: "/projects/h",
    settingsHref: "/projects/h/settings",
  },
  {
    id: "f",
    name: "globex-web",
    isPersonal: false,
    href: "/projects/f",
    settingsHref: "/projects/f/settings",
  },
];
const state = { workspaces: exampleWorkspaces(projects), threadWorkspaces: {} };
function item(
  id: string,
  label: string,
  pluginId: string | null,
): ExperimentalSidebarNavigationItem {
  return {
    id,
    label,
    pluginId,
    icon: { kind: "host", name: "extensions" },
    action: pluginId
      ? { kind: "open-plugin-panel", pluginId, panelId: "board" }
      : { kind: "new-thread" },
    isDisabled: false,
    isVisible: true,
    isLoading: false,
    shortcut: null,
    badge: null,
  };
}
const hThread = {
  id: "ht",
  projectId: "h",
  sectionId: null,
  parentThreadId: null,
  isArchived: false,
  isHidden: false,
  hasPendingInteraction: true,
  status: "idle",
  isUnread: false,
} as PluginSidebarThread;
beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});
afterEach(() => {
  cleanup();
  selectWorkspace(null);
  setWorkspacesEnabled(false);
  sessionStorage.clear();
  vi.unstubAllGlobals();
});

it("switches tabs, filters the actual navigation, keeps shared tools, and opens new threads in the workspace project", async () => {
  const app = await loadPluginApp(() => import("./app"));
  const slot = renderSlot(
    app.experimentalSidebarNavigations.find(
      (registration) => registration.id === "workspaces",
    )!,
    {
      isCompactViewport: false,
      placement: "list",
      experimental_Original: () => null,
    },
    {
      settings: { workspaces: true },
      rpc: { workspaces_get: () => state },
      sidebarThreads: {
        status: "ready",
        projects,
        threads: [hThread],
        sections: [],
      },
      sidebarNavigation: {
        items: [
          item("new", "New thread", null),
          item("acme-devops/board", "Acme DevOps", "acme-devops"),
          item("globex-devops/board", "Globex DevOps", "globex-devops"),
          item("lifeboat/board", "Lifeboat", "lifeboat"),
        ],
      },
    },
  );
  const topbar = renderSlot(
    app.appOverlays.find((overlay) => overlay.id === "workspace-topbar")!,
    {},
    {
      settings: { workspaces: true },
      rpc: { workspaces_get: () => state },
      sidebarThreads: {
        status: "ready",
        projects,
        threads: [
          hThread,
          { ...hThread, id: "idle-h", hasPendingInteraction: false },
          { ...hThread, id: "child-h", parentThreadId: "ht" },
          { ...hThread, id: "archived-h", isArchived: true },
        ],
        sections: [],
      },
    },
  );
  expect(document.querySelector(".jf-workspaces [role=tablist]")).toBeNull();
  const acme = await topbar.findByRole("tab", { name: /Acme/ });
  expect(acme.textContent).toBe("Acme2");
  // The subthread under ht needs you too: it counts on its own, but isn't a row.
  expect(acme.getAttribute("aria-description")).toBe(
    "2 threads · 2 need attention",
  );
  fireEvent.click(acme);
  expect(acme.getAttribute("aria-selected")).toBe("true");
  expect(slot.queryByRole("button", { name: "Globex DevOps" })).toBeNull();
  expect(slot.getByRole("button", { name: "Acme DevOps" })).toBeTruthy();
  expect(slot.getByRole("button", { name: "Lifeboat" })).toBeTruthy();
  expect(topbar.inspection.navigateCalls.at(-1)).toMatchObject({
    method: "toCompose",
    options: { projectId: "h" },
  });
  fireEvent.click(slot.getByRole("button", { name: "New thread" }));
  expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({
    method: "toCompose",
    options: { projectId: "h" },
  });
  fireEvent.click(slot.getByRole("button", { name: "More tools" }));
  expect(slot.getByRole("button", { name: "Globex DevOps" })).toBeTruthy();
  fireEvent.click(slot.getByRole("button", { name: "Globex DevOps" }));
  expect(slot.inspection.sidebarNavigationCalls.at(-1)).toMatchObject({
    method: "activate",
    itemId: "globex-devops/board",
  });
  fireEvent.click(topbar.getByRole("tab", { name: "Globex" }));
  fireEvent.keyDown(topbar.getByRole("tablist"), { key: "Home" });
  expect(document.activeElement).toBe(acme);
  slot.lifecycle.unmount();
  expect(topbar.getByRole("tablist", { name: "Workspaces" })).toBeTruthy();
  topbar.lifecycle.unmount();
});

it("settings report save failures and preserve the edited values for retry", async () => {
  const app = await loadPluginApp(() => import("./app"));
  const slot = renderSlot(
    app.settingsSections.find((section) => section.id === "workspaces")!,
    {},
    {
      settings: { workspaces: true },
      rpc: {
        workspaces_get: () => state,
        workspace_save: () => {
          throw new Error("Connection lost");
        },
      },
      sidebarThreads: { status: "ready", projects, threads: [], sections: [] },
      sdk: { plugins: { list: async () => ({ plugins: [] }) } },
    },
  );
  fireEvent.click(await slot.findByRole("button", { name: "Edit Acme" }));
  const name = slot.getByRole("textbox", { name: "Workspace name" });
  fireEvent.change(name, { target: { value: "Acme work" } });
  fireEvent.click(slot.getByRole("button", { name: "Save workspace" }));
  await waitFor(() =>
    expect(slot.getByRole("alert").textContent).toContain("Connection lost"),
  );
  expect((name as HTMLInputElement).value).toBe("Acme work");
  expect(
    slot
      .getByRole("button", { name: "Save workspace" })
      .hasAttribute("disabled"),
  ).toBe(false);
  slot.lifecycle.unmount();
});

it("reveals the owning workspace when a deep link opens a thread from another workspace", async () => {
  // Only the top bar turns workspaces on, and this mounts the route bridge alone.
  setWorkspacesEnabled(true);
  selectWorkspace("globex");
  const app = await loadPluginApp(() => import("./app"));
  const slot = renderSlot(
    app.appOverlays.find((overlay) => overlay.id === "workspace-route")!,
    {},
    {
      context: { threadId: "ht", projectId: "h" },
      settings: { workspaces: true },
      rpc: { workspaces_get: () => state },
      sidebarThreads: {
        status: "ready",
        projects,
        threads: [hThread],
        sections: [],
      },
    },
  );
  await waitFor(() =>
    expect(sessionStorage.getItem("jb-flow-workspace")).toBe("acme"),
  );
  expect(sessionStorage.getItem("jb-flow-workspace-last:acme")).toBe("ht");
  slot.lifecycle.unmount();
});

it("reserves top-bar space only while the app-wide bar renders and cleans up on reload or disable", async () => {
  const controller = new AbortController();
  const dispose = mountWorkspaceTopBar({ signal: controller.signal });
  expect(
    document.documentElement.classList.contains("jb-flow-workspace-bar"),
  ).toBe(false);
  const app = await loadPluginApp(() => import("./app"));
  const topbar = renderSlot(
    app.appOverlays.find((overlay) => overlay.id === "workspace-topbar")!,
    {},
    {
      settings: { workspaces: true },
      rpc: { workspaces_get: () => state },
      sidebarThreads: { status: "ready", projects, threads: [], sections: [] },
    },
  );
  await topbar.findByRole("tab", { name: "Acme" });
  expect(
    document.documentElement.classList.contains("jb-flow-workspace-bar"),
  ).toBe(true);
  topbar.lifecycle.unmount();
  expect(
    document.documentElement.classList.contains("jb-flow-workspace-bar"),
  ).toBe(false);
  window.dispatchEvent(new CustomEvent(WORKSPACE_BAR_EVENT, { detail: true }));
  expect(
    document.documentElement.classList.contains("jb-flow-workspace-bar"),
  ).toBe(true);
  controller.abort();
  expect(
    document.documentElement.classList.contains("jb-flow-workspace-bar"),
  ).toBe(false);
  window.dispatchEvent(new CustomEvent(WORKSPACE_BAR_EVENT, { detail: true }));
  expect(
    document.documentElement.classList.contains("jb-flow-workspace-bar"),
  ).toBe(false);
  dispose?.();
});

it("opens management outside the sidebar, searches memberships, and preserves choices between categories", async () => {
  const app = await loadPluginApp(() => import("./app"));
  const save = vi.fn((input) => input);
  const slot = renderSlot(
    app.appOverlays.find((overlay) => overlay.id === "workspace-topbar")!,
    {},
    {
      settings: { workspaces: true },
      rpc: { workspaces_get: () => state, workspace_save: save },
      sidebarThreads: {
        status: "ready",
        projects,
        threads: [],
        sections: [
          {
            id: "sec",
            name: "Priority",
            createdAt: 0,
            updatedAt: 0,
          },
        ],
      },
      sdk: { plugins: { list: async () => ({ plugins: [] }) } },
      sidebarNavigation: {
        items: [item("lifeboat/board", "Lifeboat", "lifeboat")],
      },
    },
  );
  await slot.findByRole("tab", { name: "Acme" });
  fireEvent.click(slot.getByRole("button", { name: "Manage workspaces" }));
  expect(slot.getByRole("dialog", { name: "Workspaces" })).toBeTruthy();
  fireEvent.change(slot.getByRole("textbox", { name: "Search projects" }), {
    target: { value: "globex" },
  });
  expect(slot.queryByRole("checkbox", { name: "acme-app" })).toBeNull();
  fireEvent.click(slot.getByRole("checkbox", { name: /globex-web/ }));
  fireEvent.click(slot.getByRole("button", { name: /Sections/ }));
  fireEvent.click(slot.getByRole("checkbox", { name: "Priority" }));
  fireEvent.click(slot.getByRole("button", { name: /Tools/ }));
  fireEvent.click(await slot.findByRole("checkbox", { name: "Lifeboat" }));
  fireEvent.click(slot.getByRole("button", { name: "Save workspace" }));
  await waitFor(() =>
    expect(save).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "acme",
        projectIds: ["h", "f"],
        sectionIds: ["sec"],
        pluginIds: expect.arrayContaining(["lifeboat"]),
      }),
    ),
  );
  fireEvent.click(slot.getByRole("button", { name: "Close" }));
  await waitFor(() => expect(slot.queryByRole("dialog")).toBeNull());
  expect(slot.getByRole("button", { name: "Manage workspaces" })).toBeTruthy();
  slot.lifecycle.unmount();
});

it("opens the JB Flow palette from the bar's Search button, shown only with the palette on", async () => {
  const app = await loadPluginApp(() => import("./app"));
  const context = {
    rpc: { workspaces_get: () => state },
    sidebarThreads: { status: "ready" as const, projects, threads: [hThread], sections: [] },
  };
  const off = renderSlot(
    app.appOverlays.find((overlay) => overlay.id === "workspace-topbar")!,
    {},
    { ...context, settings: { workspaces: true, palette: false } },
  );
  await off.findByRole("tab", { name: /Acme/ });
  expect(off.queryByRole("button", { name: "Search" })).toBeNull();
  off.lifecycle.unmount();

  const opened = vi.fn();
  window.addEventListener("jb-flow:palette", opened);
  const on = renderSlot(
    app.appOverlays.find((overlay) => overlay.id === "workspace-topbar")!,
    {},
    { ...context, settings: { workspaces: true, palette: true } },
  );
  fireEvent.click(await on.findByRole("button", { name: "Search" }));
  expect(opened).toHaveBeenCalledTimes(1);
  window.removeEventListener("jb-flow:palette", opened);
  on.lifecycle.unmount();
});

it("shows no workspace bar and filters nothing while the Workspaces setting is off", async () => {
  const app = await loadPluginApp(() => import("./app"));
  const topbar = renderSlot(
    app.appOverlays.find((overlay) => overlay.id === "workspace-topbar")!,
    {},
    {
      rpc: { workspaces_get: () => state },
      sidebarThreads: { status: "ready", projects, threads: [hThread], sections: [] },
    },
  );
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(topbar.queryByRole("tab")).toBeNull();
  topbar.lifecycle.unmount();
});

it("picks a workspace color in settings and shows it on the workspace's tab", async () => {
  const app = await loadPluginApp(() => import("./app"));
  const saved: unknown[] = [];
  const settings = renderSlot(
    app.settingsSections.find((section) => section.id === "workspaces")!,
    {},
    {
      settings: { workspaces: true },
      rpc: {
        workspaces_get: () => state,
        workspace_save: (input: unknown) => {
          saved.push(input);
          return input;
        },
      },
      sidebarThreads: { status: "ready", projects, threads: [], sections: [] },
      sdk: { plugins: { list: async () => ({ plugins: [] }) } },
    },
  );
  fireEvent.click(await settings.findByRole("button", { name: "Edit Acme" }));
  expect(settings.getByRole("radio", { name: "No color" }).getAttribute("aria-checked")).toBe("true");
  fireEvent.click(settings.getByRole("radio", { name: "Teal" }));
  expect(settings.getByRole("radio", { name: "Teal" }).getAttribute("aria-checked")).toBe("true");
  fireEvent.click(settings.getByRole("button", { name: "Save workspace" }));
  await waitFor(() => expect(saved).toHaveLength(1));
  expect(saved[0]).toMatchObject({ id: "acme", color: "teal" });
  settings.lifecycle.unmount();

  const colored = {
    ...state,
    workspaces: state.workspaces.map((workspace) => (workspace.id === "acme" ? { ...workspace, color: "teal" as const } : workspace)),
  };
  const bar = renderSlot(
    app.appOverlays.find((overlay) => overlay.id === "workspace-topbar")!,
    {},
    {
      settings: { workspaces: true },
      rpc: { workspaces_get: () => colored },
      sidebarThreads: { status: "ready", projects, threads: [hThread], sections: [] },
    },
  );
  const tab = await bar.findByRole("tab", { name: "Acme" });
  await waitFor(() => expect(tab.getAttribute("data-jf-color")).toBe("teal"));
  expect(tab.querySelector(".jf-workspace-color-dot")).not.toBeNull();
  const plain = bar.getByRole("tab", { name: "Globex" });
  expect(plain.hasAttribute("data-jf-color")).toBe(false);
  expect(plain.querySelector(".jf-workspace-color-dot")).toBeNull();
  bar.lifecycle.unmount();
});

it("starts a new workspace on a color of its own", async () => {
  const app = await loadPluginApp(() => import("./app"));
  const settings = renderSlot(
    app.settingsSections.find((section) => section.id === "workspaces")!,
    {},
    {
      settings: { workspaces: true },
      rpc: {
        workspaces_get: () => ({ ...state, workspaces: state.workspaces.map((workspace) => (workspace.id === "acme" ? { ...workspace, color: "red" as const } : workspace)) }),
      },
      sidebarThreads: { status: "ready", projects, threads: [], sections: [] },
      sdk: { plugins: { list: async () => ({ plugins: [] }) } },
    },
  );
  fireEvent.click(await settings.findByRole("button", { name: /New workspace/ }));
  // Red is taken by Acme: the next free one.
  expect(settings.getByRole("radio", { name: "Orange" }).getAttribute("aria-checked")).toBe("true");
  settings.lifecycle.unmount();
});

it("hides the thread counts on the tabs when asked, and keeps the waiting-on-you count", async () => {
  const app = await loadPluginApp(() => import("./app"));
  const bar = renderSlot(
    app.appOverlays.find((overlay) => overlay.id === "workspace-topbar")!,
    {},
    {
      settings: { workspaces: true, tabBadgeTotals: false },
      rpc: { workspaces_get: () => state },
      sidebarThreads: { status: "ready", projects, threads: [hThread], sections: [] },
    },
  );
  const tab = await bar.findByRole("tab", { name: "Acme" });
  await waitFor(() => expect(tab.getAttribute("aria-description")).toContain("1 thread"));
  expect(document.querySelector(".jf-workspace-tab-count")).toBeNull();
  bar.lifecycle.unmount();
});

it("shows eligible MCP connections only when enabled and saves their IDs separately from navigation tools", async () => {
  const app = await loadPluginApp(() => import("./app"));
  const save = vi.fn((workspace: unknown) => workspace);
  const catalog = vi.fn(() => ({
    error: null,
    connections: [
      { id: "a1", slug: "service-one", name: "Service", unavailable: null },
      { id: "a2", slug: "shared", name: "Broad", unavailable: "On by default" },
    ],
  }));
  const render = (workspaceMcp: boolean) => renderSlot(
    app.settingsSections.find(section => section.id === "workspaces")!, {},
    {
      settings: { workspaces: true, workspaceMcp },
      rpc: { workspaces_get: () => state, workspace_save: save, workspace_mcp: catalog },
      sidebarThreads: { status: "ready", projects, threads: [], sections: [] },
      sdk: { plugins: { list: async () => ({ plugins: [] }) } },
    },
  );
  const off = render(false);
  await off.findByRole("button", { name: "Edit Acme" });
  expect(off.queryByRole("button", { name: /MCP/ })).toBeNull();
  off.lifecycle.unmount();
  const view = render(true);
  fireEvent.click(await view.findByRole("button", { name: "Edit Acme" }));
  expect(catalog).not.toHaveBeenCalled();
  fireEvent.click(view.getByRole("button", { name: /MCP/ }));
  const option = await view.findByRole("checkbox", { name: /Service/ });
  expect(view.getByRole("checkbox", { name: /Broad/ }).hasAttribute("disabled")).toBe(true);
  fireEvent.click(option);
  fireEvent.click(view.getByRole("button", { name: "Save workspace" }));
  await waitFor(() => expect(save).toHaveBeenCalled());
  expect(save.mock.calls[0]![0]).toMatchObject({ id: "acme", mcpConnectionIds: ["a1"], pluginIds: state.workspaces[0]!.pluginIds });
  view.lifecycle.unmount();
});

it("keeps a saved connection removable while the gateway is unavailable, and can retry", async () => {
  const app = await loadPluginApp(() => import("./app"));
  const catalog = vi.fn()
    .mockResolvedValueOnce({ error: "Gateway unavailable", connections: [] })
    .mockResolvedValue({ error: null, connections: [{ id: "saved", slug: "service", name: "Service", unavailable: null }] });
  const view = renderSlot(app.settingsSections.find(section => section.id === "workspaces")!, {}, {
    settings: { workspaces: true, workspaceMcp: true },
    rpc: {
      workspaces_get: () => ({ ...state, workspaces: [{ ...state.workspaces[0], mcpConnectionIds: ["saved"] }] }),
      workspace_mcp: catalog,
    },
    sidebarThreads: { status: "ready", projects, threads: [], sections: [] },
    sdk: { plugins: { list: async () => ({ plugins: [] }) } },
  });
  fireEvent.click(await view.findByRole("button", { name: /MCP/ }));
  expect((await view.findByRole("alert")).textContent).toBe("Gateway unavailable");
  expect(view.getByRole("checkbox", { name: /saved/ }).getAttribute("aria-checked")).toBe("true");
  fireEvent.click(view.getByRole("button", { name: "Retry" }));
  expect((await view.findByRole("checkbox", { name: /Service/ })).getAttribute("aria-checked")).toBe("true");
  expect(catalog.mock.calls.at(-1)![0]).toEqual({ retry: true });
  view.lifecycle.unmount();
});
