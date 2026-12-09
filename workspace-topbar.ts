export const WORKSPACE_BAR_EVENT = "jb-flow-workspace-bar-visible";
/** Detail: the active workspace's color name, or null for All and No workspace. */
export const WORKSPACE_AMBIENT_EVENT = "jb-flow-workspace-ambient";
const ROOT_CLASS = "jb-flow-workspace-bar";
const AMBIENT_ATTRIBUTE = "data-jf-ambient";

export function mountWorkspaceTopBar({ signal }: { signal: AbortSignal }) {
  if (signal.aborted) return;
  const root = document.documentElement;
  const update = (event: Event) => {
    const detail: unknown = (event as CustomEvent<unknown>).detail;
    if (typeof detail === "boolean") root.classList.toggle(ROOT_CLASS, detail);
  };
  // The polish stylesheet tints the window's ambient light with this color.
  const ambient = (event: Event) => {
    const detail: unknown = (event as CustomEvent<unknown>).detail;
    if (typeof detail === "string" && detail) root.setAttribute(AMBIENT_ATTRIBUTE, detail);
    else root.removeAttribute(AMBIENT_ATTRIBUTE);
  };
  window.addEventListener(WORKSPACE_BAR_EVENT, update, { signal });
  window.addEventListener(WORKSPACE_AMBIENT_EVENT, ambient, { signal });
  const cleanup = () => {
    root.classList.remove(ROOT_CLASS);
    root.removeAttribute(AMBIENT_ATTRIBUTE);
  };
  signal.addEventListener("abort", cleanup, { once: true });
  return () => {
    cleanup();
    window.removeEventListener(WORKSPACE_BAR_EVENT, update);
    window.removeEventListener(WORKSPACE_AMBIENT_EVENT, ambient);
    signal.removeEventListener("abort", cleanup);
  };
}
