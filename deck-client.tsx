// One opt-in controller endpoint per BB window. Even when a pane is focused
// behind an overlay, only the card's own handlers can receive a press.
import { useLayoutEffect, useRef, useState } from "react";
import {
  experimental_useAppPanel as useAppPanel, experimental_useSidebarThreads as useSidebarThreads,
  useBbNavigate, useComposers, useRealtime, useSettings,
} from "@get-bb/plugin-sdk/app";
import { CATCH_UP_EVENT } from "./catch-up-model";
import { useCatchUpBadge } from "./catch-up";
import { currentSurface, useActiveSurface, type DeckHandlers } from "./deck-surface";
import type { DeckAction, DeckView } from "./deck-control";
import { useFlowState } from "./flow-state";
import { notifyReplyChoiceSent } from "./next-in-now";
import { MODAL_OPEN, PALETTE_EVENT } from "./palette";
import { PRS_TAB } from "./panel-tabs";
import { OPEN_QUEUE_EVENT, STATUS_PANES_EVENT } from "./pane-commands-model";
import { sortOverride, useSidebarView } from "./sidebar-view";
import { useSelectedWorkspace } from "./workspace-client";

const visible = () => document.visibilityState === "visible" && document.hasFocus();
const emit = (name: string, detail?: string) => window.dispatchEvent(new CustomEvent(name, { detail }));

type Props = {
  threadId: string | null;
  panes: DeckView["panes"];
  toggleFocus: (id: string) => Promise<boolean>;
};

export function DeckClient({ threadId: paneId, panes, toggleFocus }: Props) {
  const { state, rpc, connection } = useFlowState();
  const { values } = useSettings();
  const navigate = useBbNavigate();
  const panel = useAppPanel();
  const surface = useActiveSurface();
  const selected = useSelectedWorkspace();
  const workspaceId = surface ? surface.workspaceId : selected;
  const createdRowOrder = sortOverride(useSidebarView(workspaceId).sort);
  const badge = useCatchUpBadge(state, values?.catchUp === true);
  const { threads } = useSidebarThreads();
  const threadId = surface ? surface.threadId : paneId;
  const thread = threads.find((item) => item.id === threadId);
  const draft = useComposers().some(({ scope, isEmpty, isSubmitting }) =>
    scope.kind === "thread" && scope.threadId === threadId && (!isEmpty || isSubmitting));
  const [sent, setSent] = useState<string | null>(null);
  const context = thread ? `${thread.id}:${thread.updatedAt}` : null;
  const handlers: DeckHandlers = surface ? { ...surface.handlers } : {
    next: (id) => navigate.toThread(id),
    panes: () => emit(OPEN_QUEUE_EVENT),
    "your-move": (id) => navigate.toThread(id),
    radar: (id) => navigate.toThread(id),
    palette: () => emit(PALETTE_EVENT),
    dashboard: () => navigate.toPluginPanel("dashboard"),
  };
  if (!surface) {
    if (values?.catchUp) handlers["catch-up"] = () => emit(CATCH_UP_EVENT);
    if (values?.threadMonitor && paneId) handlers["pane-status"] = () => emit(STATUS_PANES_EVENT);
    if (paneId) {
      if (values?.nowQueue && state) handlers.focus = () => toggleFocus(paneId);
      handlers.snooze = () => emit("jb-flow:snooze", paneId);
      handlers.prs = () => panel.openTab({ tab: PRS_TAB, title: "Pull requests" });
    }
  }
  if (draft && surface) {
    for (const name of ["done", "keep", "archive", "snooze", "preset", "fresh", "undo", "open", "split"] as const) delete handlers[name];
  }
  if (thread && context !== sent && thread.status === "idle" && !draft && !thread.hasPendingInteraction &&
      thread.queuedWork === "none" && (!surface || surface.canAnswer)) {
    handlers.answer = async (text) => {
      await rpc.call("thread_reply", { threadId: thread.id, text });
      setSent(context);
      if (surface?.isCurrent()) surface.answered();
      notifyReplyChoiceSent(thread.id);
    };
  }
  const view: DeckView = {
    threadId, updatedAt: thread?.updatedAt ?? null,
    workspaceId,
    ...(createdRowOrder === undefined ? {} : { createdRowOrder }),
    count: values?.catchUp ? badge?.count ?? 0 : null,
    catchUp: surface?.catchUp ?? null,
    inFocus: !!threadId && state?.focused[threadId] !== undefined,
    panes: surface ? null : panes, actions: Object.keys(handlers) as DeckAction[],
  };
  // A new id per mount, including duplicated tabs with the same sessionStorage.
  const [client] = useState(() => crypto.getRandomValues(new Uint32Array(4)).join("-"));
  const revision = useRef(0);
  const connected = connection === "connected";
  const mounted = useRef(false);
  const live = useRef({ view, handlers, surface, connected });
  useLayoutEffect(() => { live.current = { view, handlers, surface, connected }; });
  const report = (rotate = true) => {
    if (!mounted.current) return;
    if (rotate) revision.current++;
    void rpc.call("deck_report", { client, revision: revision.current, view: live.current.connected && visible() ? live.current.view : null })
      .catch(() => undefined);
  };
  const key = JSON.stringify(view);
  useLayoutEffect(() => {
    mounted.current = true;
    const update = () => report();
    window.addEventListener("blur", update);
    window.addEventListener("focus", update);
    document.addEventListener("visibilitychange", update);
    const timer = window.setInterval(() => { if (visible() && live.current.connected) report(false); }, 15_000);
    return () => {
      mounted.current = false;
      clearInterval(timer);
      window.removeEventListener("blur", update);
      window.removeEventListener("focus", update);
      document.removeEventListener("visibilitychange", update);
      void rpc.call("deck_report", { client, revision: ++revision.current, view: null }).catch(() => undefined);
    };
  }, [client, rpc]);
  useLayoutEffect(() => { report(); }, [key, connected, rpc]);

  const busy = useRef(false);
  useRealtime("jb-flow-deck", async (payload) => {
    if (!payload || typeof payload !== "object" || !("id" in payload) || !("token" in payload)) return;
    const { id, token } = payload;
    if (typeof id !== "string" || typeof token !== "string" || busy.current || token !== `${client}.${revision.current}`) return;
    busy.current = true;
    let ok = false;
    const started = performance.now();
    try {
      const press = await rpc.call("deck_take", { id, token });
      if (!press || performance.now() - started > 2_000 || !live.current.connected || token !== `${client}.${revision.current}` || !visible()) return;
      const current = currentSurface();
      if (!!current !== !!live.current.surface || (current && !current.isCurrent())) return;
      const modal = document.querySelector(MODAL_OPEN);
      if (modal && !modal.querySelector(".jf-catchup")) return;
      if (!live.current.handlers[press.action]) return;
      // A queued card may have settled without changing the visible controls.
      // Use the latest committed session for Undo and the rest of the handlers.
      const handler = current && press.action !== "answer" ? current.handlers[press.action] : live.current.handlers[press.action];
      if (!handler) return;
      ok = (await handler(press.value)) !== false;
    } catch {
      // Report a failure to the physical key. Never fall back to a keystroke.
    } finally {
      busy.current = false;
      void rpc.call("deck_ack", { id, token, ok }).catch(() => undefined);
      report();
    }
  });
  return null;
}
