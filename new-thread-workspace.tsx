// A workspace menu in the new-thread composer, so a thread lands in the right
// workspace when it starts instead of being moved afterwards. It defaults to
// the workspace tab in view. bb creates the thread; the bridge assigns it once
// this browser opens it.
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import * as DropdownMenuPrimitive from "@radix-ui/react-dropdown-menu";
import {
  experimental_useSidebarThreads as useSidebarThreads,
  useBbContext,
  useComposers,
  useSettings,
} from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import { useSelectedWorkspace, useWorkspaces } from "./workspace-client";
import {
  newThreadWorkspace,
  resolveAssignment,
  ASSIGN_WINDOW_MS,
  type ArmedAssignment,
  type NewThreadWorkspace,
} from "./new-thread-workspace-model";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { usePortalScopeProps } from "@/lib/portal-scope";

// The pick for the next new thread, shared by the menu and the bridge. Null
// follows the workspace tab; it resets after each send.
let picked: NewThreadWorkspace | null = null;
const listeners = new Set<() => void>();
function pick(next: NewThreadWorkspace | null) {
  picked = next;
  for (const listener of listeners) listener();
}
function usePicked() {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    () => picked,
  );
}

function useNewThreadWorkspace() {
  const enabled = useSettings().values?.workspaces === true;
  const { state, ready } = useWorkspaces();
  const selectedTab = useSelectedWorkspace();
  const value = newThreadWorkspace(usePicked(), selectedTab, state);
  return { active: enabled && ready && state.workspaces.length > 0, state, value };
}

/** The menu beside the new-thread composer's other pickers. */
export function NewThreadWorkspacePicker() {
  const { active, state, value } = useNewThreadWorkspace();
  const portalScope = usePortalScopeProps();
  if (!active) return null;
  const workspace = state.workspaces.find((candidate) => candidate.id === value);
  const label = workspace?.name ?? (value === "unassigned" ? "No workspace" : "Automatic workspace");
  const item =
    "relative flex cursor-default select-none items-center gap-2 rounded-sm px-2 py-1.5 text-xs outline-none data-[highlighted]:bg-state-hover";
  const choose = (next: NewThreadWorkspace) => pick(next);
  return (
    <DropdownMenuPrimitive.Root>
      <DropdownMenuPrimitive.Trigger asChild>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="jf-new-thread-workspace gap-1.5 px-2 text-muted-foreground"
          aria-label={`Workspace for the new thread: ${label}`}
          data-jf-color={workspace?.color}
        >
          {workspace?.color ? <i className="jf-workspace-color-dot" aria-hidden="true" /> : <Icon name="Layers" className="size-3.5" />}
          <span className="max-w-40 truncate">{label}</span>
          <Icon name="ChevronDown" className="size-3" />
        </Button>
      </DropdownMenuPrimitive.Trigger>
      <DropdownMenuPrimitive.Portal>
        <DropdownMenuPrimitive.Content
          {...portalScope}
          align="start"
          sideOffset={6}
          className="z-50 min-w-48 max-w-80 overflow-hidden rounded-md border bg-popover p-1 text-popover-foreground shadow-md"
        >
          <DropdownMenuPrimitive.Label className="px-2 pb-1 pt-1.5 text-[11px] text-muted-foreground">
            Start the thread in
          </DropdownMenuPrimitive.Label>
          <DropdownMenuPrimitive.RadioGroup value={value} onValueChange={choose}>
            {state.workspaces.map((candidate) => (
              <DropdownMenuPrimitive.RadioItem key={candidate.id} value={candidate.id} className={item} data-jf-color={candidate.color}>
                {candidate.color ? <i className="jf-workspace-color-dot" aria-hidden="true" /> : <span className="w-[7px]" />}
                <span className="truncate">{candidate.name}</span>
                <DropdownMenuPrimitive.ItemIndicator className="ml-auto">
                  <Icon name="Check" className="size-3" />
                </DropdownMenuPrimitive.ItemIndicator>
              </DropdownMenuPrimitive.RadioItem>
            ))}
            <DropdownMenuPrimitive.Separator className="-mx-1 my-1 h-px bg-border" />
            <DropdownMenuPrimitive.RadioItem value="auto" className={item}>
              <span className="w-[7px]" />
              Automatic (from section or project)
              <DropdownMenuPrimitive.ItemIndicator className="ml-auto">
                <Icon name="Check" className="size-3" />
              </DropdownMenuPrimitive.ItemIndicator>
            </DropdownMenuPrimitive.RadioItem>
            <DropdownMenuPrimitive.RadioItem value="unassigned" className={item}>
              <span className="w-[7px]" />
              No workspace
              <DropdownMenuPrimitive.ItemIndicator className="ml-auto">
                <Icon name="Check" className="size-3" />
              </DropdownMenuPrimitive.ItemIndicator>
            </DropdownMenuPrimitive.RadioItem>
          </DropdownMenuPrimitive.RadioGroup>
        </DropdownMenuPrimitive.Content>
      </DropdownMenuPrimitive.Portal>
    </DropdownMenuPrimitive.Root>
  );
}

/**
 * Always mounted: notes each send from the new-thread composer, then assigns
 * the thread it opens. Lives outside the composer, which unmounts as bb
 * navigates to the new thread.
 */
export function NewThreadWorkspaceBridge() {
  const { active, state, value } = useNewThreadWorkspace();
  const { rpc, refresh } = useWorkspaces();
  const composer = useComposers().find((candidate) => candidate.scope.kind === "new-thread") ?? null;
  const { threadId } = useBbContext();
  const { threads } = useSidebarThreads();
  const [armed, setArmed] = useState<ArmedAssignment | null>(null);
  const valueRef = useRef(value);
  valueRef.current = value;

  useEffect(() => {
    if (!active || !composer) return;
    return composer.onSubmitted(() => {
      setArmed({ target: valueRef.current, at: Date.now() });
      pick(null);
    });
  }, [active, composer]);

  useEffect(() => {
    if (!armed) return;
    const outcome = resolveAssignment(armed, threadId, threads, state, Date.now());
    if (outcome.kind === "wait") {
      // Forget it once the window closes, even if nothing else re-renders.
      const timer = window.setTimeout(() => setArmed(null), Math.max(0, armed.at + ASSIGN_WINDOW_MS - Date.now()));
      return () => window.clearTimeout(timer);
    }
    setArmed(null);
    if (outcome.kind === "drop") return;
    rpc
      .call("workspace_assign", { threadId: outcome.threadId, workspaceId: outcome.workspaceId, automatic: false })
      .then(() => refresh())
      .catch((cause: unknown) => toast.error(cause instanceof Error ? cause.message : "Couldn't move the new thread to its workspace."));
  }, [armed, threadId, threads, state, rpc, refresh]);

  return null;
}
