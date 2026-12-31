import { useSyncExternalStore } from "react";

export type SidebarGroup = "triage" | "projects" | "flat";
export type SidebarSort = "updated" | "created";
/** Without a workspace override, follow the global creation-order setting. */
export type SidebarView = { group: SidebarGroup; sort?: SidebarSort };

export function sortOverride(sort?: SidebarSort): boolean | undefined {
  return sort === undefined ? undefined : sort === "created";
}

const VIEW_KEY = "jb-flow:sidebar-view";
const viewKey = (workspace: string | null) => `${VIEW_KEY}:${JSON.stringify(workspace)}`;
const session = new Map<string, string>();
const listeners = new Set<() => void>();

function read(workspace: string | null) {
  const key = viewKey(workspace);
  try {
    return session.get(key) ?? localStorage.getItem(key) ?? localStorage.getItem(VIEW_KEY);
  } catch {
    return null;
  }
}

function parse(value: string | null): SidebarView {
  // The old flat view always used last update, even with creation order enabled.
  if (value === "last-updated") return { group: "flat", sort: "updated" };
  if (value === "projects") return { group: "projects" };
  if (!value || value === "triage") return { group: "triage" };
  try {
    const { group, sort } = JSON.parse(value);
    return {
      group: group === "flat" || group === "projects" ? group : "triage",
      sort: sort === "created" || sort === "updated" ? sort : undefined,
    };
  } catch {
    return { group: "triage" };
  }
}

export function sidebarView(workspace: string | null) {
  return parse(read(workspace));
}

export function saveSidebarView(workspace: string | null, view: SidebarView) {
  const key = viewKey(workspace);
  const value = JSON.stringify(view);
  try {
    localStorage.setItem(key, value);
    session.delete(key);
  } catch {
    session.set(key, value);
  }
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  window.addEventListener("storage", listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", listener);
  };
}

export function useSidebarView(workspace: string | null) {
  return parse(useSyncExternalStore(subscribe, () => read(workspace)));
}

/** Folds belong to a grouping. Keep the old flat key for Snoozed and Filters. */
export function foldStorage(workspace: string | null, group: SidebarGroup) {
  const key = "jb-flow:collapsed";
  if (workspace === null && group === "triage") return key;
  return `${key}:${JSON.stringify([workspace, group === "flat" ? "last-updated" : group])}`;
}
