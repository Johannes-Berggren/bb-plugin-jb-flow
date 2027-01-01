// Catch up: the threads that wait on you and the unread ones, one card at a
// time, like Slack's. The same deck runs in the Catch up page and in an overlay
// (the command, the palette and the home page open it). Which threads and in
// what order lives in catch-up-model.ts; this file renders the deck and owns
// every side effect. Each card embeds the thread itself (bb's ThreadChat, with
// its composer). bb marks a thread read while its ThreadChat is on screen, and so
// do Done and Snooze; Keep unread puts it back. On a thread that still
// waits on you Done is Later: the card stays out until the next morning or until
// the thread moves. The deck is one continuous queue: threads that turn up while
// you work join at the end, and the end screen shows once nothing is left.
import "./catch-up.css";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent, RefObject } from "react";
import type { z } from "zod";
import {
  ThreadChat,
  experimental_useSidebarThreads as useSidebarThreads,
  useBbNavigate,
  useComposers,
  useRpc,
  useSdk,
  useSettings,
} from "@get-bb/plugin-sdk/app";
import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import { useBranchPr } from "./branch-pr";
import type { FlowState, rpcContract } from "./server";
import {
  CATCH_UP_EVENT,
  TIER_LABEL,
  answerKey,
  answerText,
  badgeFor,
  buildQueue,
  bulkReadable,
  countsOver,
  current,
  deckPace,
  freshIds,
  isBusy,
  keyAnswerable,
  laterUntil,
  paceLine,
  parseSession,
  progress,
  pullFresh,
  queueLine,
  reconcile,
  record,
  recordBulk,
  reopenAnswer,
  requeueKept,
  resumable,
  sealAnswer,
  settle,
  splitLater,
  startSession,
  storable,
  workingLine,
  workingThreads,
  summary,
  swipeOutcome,
  undo,
  undoBlocked,
  upcoming,
  type CardMove,
  type CatchUpBadge,
  type CatchUpItem,
  type Outcome,
  type Session,
  type Since,
} from "./catch-up-model";
import { addCount, forgetCounts, useCounts } from "./catch-up-counts";
import { endLater, forgetLater, passLater, useLater } from "./catch-up-later";
import { useDeckSurface, type DeckHandlers } from "./deck-surface";
import { notifyReplyChoiceSent } from "./next-in-now";
import { entryFor, sidebarNowThread, waited } from "./now-model";
import { ago } from "./palette-model";
import { triageReason } from "./triage-model";
import { SNOOZE_PRESETS, formatWhen, parseWhen } from "./when";
import { useSelectedWorkspace, useWorkspaces } from "./workspace-client";
import { inWorkspace } from "./workspaces";
import { PrList, SkeletonRows, StatusIcon, rowStatus, runInfo, threadPrs, useNow } from "./ui-extras";
import { useSidebarThreadActions } from "./thread-actions";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";

type Rpc = ReturnType<typeof useRpc<typeof rpcContract>>;
type CardData = z.infer<(typeof rpcContract)["catch_up_card"]["output"]>;
type Mode = "card" | "snooze" | "help" | "confirm-all";
type Strip = { id: number; text: string; undoable: boolean; error?: boolean };

/** How long the undo line stays, and how long an archive waits for an undo before it happens. */
const UNDO_MS = 8_000;
/** How long a card's composer may keep focusing itself after the first time it is sent back. */
const SETTLE_MS = 600;

const errorText = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));
const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;
const short = (text: string) => (text.length > 40 ? `${text.slice(0, 39)}…` : text);
/** In the card's embedded thread: its composer, buttons and menus keep their own keys. */
const inChat = (element: Element | null) => element?.closest(".jf-catchup-chat") != null;
const CHAT_CONTROLS = "input, textarea, select, button, a, [contenteditable='true'], [role='button'], [role='menuitem'], [role='option'], [role='tab']";

// --- opening -------------------------------------------------------------------------

// The Catch up page, while one is mounted: the command focuses it instead of
// opening a second deck over it.
let pagesMounted = 0;
const FOCUS_PAGE_EVENT = "jb-flow:catch-up-focus";

/** Open state for the overlay; CATCH_UP_EVENT opens it while Catch up is on. */
export function useCatchUpTrigger(enabled: boolean) {
  const [open, setOpen] = useState(false);
  const live = useRef(enabled);
  live.current = enabled;
  useEffect(() => {
    const onOpen = () => {
      if (!live.current) return;
      if (pagesMounted > 0) window.dispatchEvent(new CustomEvent(FOCUS_PAGE_EVENT));
      else setOpen(true);
    };
    window.addEventListener(CATCH_UP_EVENT, onOpen);
    return () => window.removeEventListener(CATCH_UP_EVENT, onOpen);
  }, []);
  useEffect(() => {
    if (!enabled) setOpen(false);
  }, [enabled]);
  const close = useCallback(() => setOpen(false), []);
  return { open, close };
}

// --- one session per window, shared by the page and the overlay -------------------------
// A copy in the window's session storage carries it across a reload of the window or the plugin.

const SESSION_KEY = "jb-flow:catch-up-session";
function storedSession(): Session | null {
  try {
    return parseSession(JSON.parse(sessionStorage.getItem(SESSION_KEY) ?? "null"));
  } catch {
    return null;
  }
}
let session: Session | null = storedSession();
/** The session is from before a reload and hasn't been checked against the threads yet. */
let unchecked = session !== null;
const sessionListeners = new Set<() => void>();
function setSession(next: Session | null) {
  if (next === session) return;
  session = next;
  try {
    if (next === null) sessionStorage.removeItem(SESSION_KEY);
    else sessionStorage.setItem(SESSION_KEY, JSON.stringify(storable(next)));
  } catch {
    /* The session still holds until a reload. */
  }
  for (const listener of sessionListeners) listener();
}
const updateSession = (change: (current: Session) => Session) => {
  if (session !== null) setSession(change(session));
};
/** An answer that didn't go out: its card is to handle again, so it isn't counted. */
function reopenCard(threadId: string) {
  const entry = [...(session?.items ?? [])].reverse().find((candidate) => candidate.threadId === threadId && (candidate.outcome === "answered" || candidate.outcome === "replied"));
  if (entry) addCount("answered", entry.ms, -1);
  updateSession((current) => reopenAnswer(current, threadId, Date.now()));
}
const subscribeSession = (listener: () => void) => {
  sessionListeners.add(listener);
  return () => {
    sessionListeners.delete(listener);
  };
};
const useSession = () => useSyncExternalStore(subscribeSession, () => session);

// --- cards: loaded once per thread update, the next two ahead of time -------------------

const cards = new Map<string, CardData>();
const latestCards = new Map<string, CardData>();
const loading = new Map<string, Promise<CardData>>();
const cardKey = (threadId: string, updatedAt: number, since: number | null) => `${threadId}:${updatedAt}:${since ?? "new"}`;

/** Drop what's in memory and read the session back, as a reload does (tests). */
export function reloadCatchUp() {
  session = storedSession();
  unchecked = session !== null;
  cards.clear();
  latestCards.clear();
  loading.clear();
}

/** Forget the session, the counts and loaded cards (tests, so one case doesn't resume the last). */
export function forgetCatchUp() {
  setSession(null);
  unchecked = false;
  forgetCounts();
  forgetLater();
  cards.clear();
  latestCards.clear();
  loading.clear();
}

function loadCard(rpc: Rpc, threadId: string, updatedAt: number, since: number | null): Promise<CardData> {
  const key = cardKey(threadId, updatedAt, since);
  const hit = cards.get(key);
  if (hit) return Promise.resolve(hit);
  const inflight = loading.get(key);
  if (inflight) return inflight;
  const request = rpc
    .call("catch_up_card", { threadId, since })
    .then((card) => {
      cards.set(key, card);
      latestCards.set(threadId, card);
      if (cards.size > 40) cards.delete(cards.keys().next().value!);
      return card;
    })
    .finally(() => loading.delete(key));
  loading.set(key, request);
  return request;
}

/** `fresh`: the card is for this version of the thread, not an older one shown while the new one loads. */
function useCard(threadId: string | null, updatedAt: number, since: number | null): { card: CardData | null; fresh: boolean } {
  const rpc = useRpc<typeof rpcContract>();
  const key = threadId === null ? null : cardKey(threadId, updatedAt, since);
  const [loaded, setLoaded] = useState<{ key: string; card: CardData | null } | null>(null);
  useEffect(() => {
    if (threadId === null || key === null || cards.has(key)) return;
    let live = true;
    loadCard(rpc, threadId, updatedAt, since).then(
      (card) => {
        if (live) setLoaded({ key, card });
      },
      () => {
        if (live) setLoaded({ key, card: null });
      },
    );
    return () => {
      live = false;
    };
  }, [key, rpc, since, threadId, updatedAt]);
  if (threadId === null || key === null) return { card: null, fresh: false };
  const cached = cards.get(key);
  if (cached) return { card: cached, fresh: true };
  if (loaded?.key === key) return { card: loaded.card, fresh: loaded.card !== null };
  // A newer version is loading: keep the one on screen meanwhile.
  return { card: latestCards.get(threadId) ?? null, fresh: false };
}

// --- scope, queue and badge ---------------------------------------------------------------

function useQueue(flow: FlowState | null, everywhere: boolean) {
  const { status, threads, projects } = useSidebarThreads();
  const { state: workspaceState, ready: workspacesReady } = useWorkspaces();
  const selected = useSelectedWorkspace();
  const nowEnabled = useSettings().values?.nowQueue === true;
  const now = useNow(30_000);
  const passes = useLater();
  const scope = everywhere ? null : selected;
  const include = useCallback(
    (thread: PluginSidebarThread) => inWorkspace(thread, scope, workspaceState, threads),
    [scope, threads, workspaceState],
  );
  // Everything the deck could hold, then without the cards passed until later.
  const all = useMemo(() => buildQueue(threads, flow, include, { now, nowEnabled }), [flow, include, now, nowEnabled, threads]);
  const { deck: queue, waiting } = useMemo(() => splitLater(all, passes, now), [all, now, passes]);
  const needs = useMemo(() => new Set(all.filter((entry) => entry.needs).map((entry) => entry.thread.id)), [all]);
  return {
    queue,
    /** Passed until later, and still waiting on you. */
    waiting,
    /** Every thread that waits on you, passed or not. */
    needs,
    threads,
    projects,
    include,
    scope,
    selected,
    nowEnabled,
    now,
    workspaceName: workspaceState.workspaces.find((workspace) => workspace.id === selected)?.name ?? (selected === "unassigned" ? "No workspace" : null),
    ready: status === "ready" && flow !== null && (scope === null || workspacesReady),
  };
}

/** The Catch up page's badge: unread threads in the current workspace. */
export function useCatchUpBadge(flow: FlowState | null, enabled: boolean): CatchUpBadge | null {
  const { queue, ready } = useQueue(flow, false);
  return enabled && ready ? badgeFor(queue) : null;
}

/** "Catch up: 9 to catch up · 2 waiting on you" above Your move on the home page. */
export function CatchUpHomeEntry({ flow }: { flow: FlowState | null }) {
  const enabled = useSettings().values?.catchUp === true;
  const { queue, ready } = useQueue(flow, false);
  if (!enabled || !ready || queue.length === 0) return null;
  const [total, need] = queueLine(queue).split(" · ");
  return (
    <button
      type="button"
      className="jf-catchup-home"
      data-needs={need !== undefined || undefined}
      onClick={() => window.dispatchEvent(new CustomEvent(CATCH_UP_EVENT))}
    >
      <span className="jf-catchup-home-icon" aria-hidden="true">
        <Icon name="MailOpen" className="size-4" />
      </span>
      <span className="jf-catchup-home-text">
        <strong>Catch up</strong>
        <span className="jf-catchup-home-detail">
          {total}
          {need !== undefined ? (
            <>
              {" · "}
              <span className="jf-catchup-home-needs">{need}</span>
            </>
          ) : null}
        </span>
      </span>
      <Icon name="ArrowRight" className="jf-catchup-home-go size-3.5" />
    </button>
  );
}

// --- the overlay and the page ----------------------------------------------------------

export function CatchUpOverlay({ flow, onClose }: { flow: FlowState | null; onClose: () => void }) {
  const mode = useRef<Mode>("card");
  const root = useRef<HTMLDivElement>(null);
  const onModeChange = useCallback((next: Mode) => {
    mode.current = next;
  }, []);
  // The page behind the dialog can focus itself after the deck opens: bb's home composer
  // does when a workspace tab navigates there. That would take the card's keys out of sight.
  useEffect(() => {
    const keep = ({ target }: FocusEvent) => {
      if (!(target instanceof Element) || root.current === null || root.current.contains(target)) return;
      if (target.closest('[aria-hidden="true"]')) root.current.focus({ preventScroll: true });
    };
    document.addEventListener("focusin", keep);
    return () => document.removeEventListener("focusin", keep);
  }, []);
  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogContent
        hideCloseButton
        className="jf-catchup-dialog top-[8%] max-w-[720px] translate-y-0 gap-0 overflow-hidden p-0 sm:rounded-xl"
        onEscapeKeyDown={(event) => {
          // Escape leaves the thread's composer, then snooze or help, before it closes.
          if (inChat(document.activeElement)) {
            event.preventDefault();
            root.current?.focus();
          } else if (mode.current !== "card") event.preventDefault();
        }}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          root.current?.focus();
        }}
      >
        <DialogTitle className="sr-only">Catch up</DialogTitle>
        <DialogDescription className="sr-only">
          Unread threads one at a time. Right arrow marks read, left arrow keeps unread, Z undoes, question mark lists every key.
        </DialogDescription>
        <CatchUpDeck flow={flow} variant="overlay" onClose={onClose} rootRef={root} onModeChange={onModeChange} />
      </DialogContent>
    </Dialog>
  );
}

export function CatchUpPage({ flow }: { flow: FlowState | null }) {
  const enabled = useSettings().values?.catchUp === true;
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!enabled) return;
    pagesMounted += 1;
    const focus = () => root.current?.focus();
    window.addEventListener(FOCUS_PAGE_EVENT, focus);
    return () => {
      pagesMounted -= 1;
      window.removeEventListener(FOCUS_PAGE_EVENT, focus);
    };
  }, [enabled]);
  if (!enabled) {
    return (
      <div className="jf-catchup-page">
        <p className="jf-catchup-empty">Catch up is off. Turn it on under Settings → JB Flow.</p>
      </div>
    );
  }
  return (
    <div className="jf-catchup-page">
      <CatchUpDeck flow={flow} variant="page" rootRef={root} />
    </div>
  );
}

// --- the deck --------------------------------------------------------------------------

function CatchUpDeck({
  flow,
  variant,
  onClose,
  rootRef,
  onModeChange,
}: {
  flow: FlowState | null;
  variant: "overlay" | "page";
  onClose?: () => void;
  rootRef: RefObject<HTMLDivElement | null>;
  onModeChange?: (mode: Mode) => void;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const sdk = useSdk();
  const navigate = useBbNavigate();
  const actions = useSidebarThreadActions();
  const settings = useSettings().values;
  const workspacesOn = settings?.workspaces === true;
  const controller = settings?.streamDeck === true;
  const [editing, setEditing] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  useEffect(() => {
    if (!controller || variant !== "page") return;
    const resume = () => setDismissed(false);
    window.addEventListener(FOCUS_PAGE_EVENT, resume);
    return () => window.removeEventListener(FOCUS_PAGE_EVENT, resume);
  }, [controller, variant]);
  const [everywhere, setEverywhere] = useState(false);
  const { queue, waiting, needs, threads, projects, include, scope, selected, nowEnabled, now, workspaceName, ready } = useQueue(flow, everywhere);
  const shared = useSession();
  const liveById = useMemo(() => new Map(threads.map((thread) => [thread.id, thread])), [threads]);

  // Deal once the threads and the plugin state are in, or carry on a recent session.
  const [dealtFor, setDealtFor] = useState<{ scope: string | null } | null>(null);
  const [resumedWith, setResumedWith] = useState<number | null>(null);
  useEffect(() => {
    if (!ready || (dealtFor !== null && dealtFor.scope === scope)) return;
    const at = Date.now();
    // What a reload may have cut short is checked against the threads first.
    let carried = session;
    if (unchecked && session !== null) {
      const checked = reconcile(session, liveById, needs);
      carried = checked.session;
      // Those cards are to handle again, so they aren't counted. A key's answer was counted as answered.
      for (const entry of checked.reopened) if (entry.outcome !== null) addCount(entry.outcome === "replied" ? "answered" : entry.outcome, entry.ms, -1);
    }
    unchecked = false;
    if (dealtFor === null && resumable(carried, scope, at)) {
      setResumedWith(carried.items.filter((entry) => entry.outcome === null).length);
      setSession({ ...carried, touchedAt: at });
    } else {
      setResumedWith(null);
      setSession(startSession(queue, scope, at));
    }
    setDealtFor({ scope });
    // liveById and needs are read as of the deal.
  }, [dealtFor, queue, ready, scope]);
  const active = dealtFor !== null && shared !== null && shared.scope === dealtFor.scope ? shared : null;
  // One continuous queue: a thread that turns up (or comes back after your reply)
  // joins at the end, so the end screen only shows once nothing is left.
  const arrivals = ready && active ? freshIds(active, queue).join(",") : "";
  useEffect(() => {
    if (arrivals !== "") updateSession((current) => (current.scope === scope ? pullFresh(current, queue, Date.now()) : current));
    // `arrivals` names what the queue holds that the deck doesn't.
  }, [arrivals, queue, scope]);

  // Threads an undo is marking unread again: not "read elsewhere" while that lands.
  const restoring = useRef(new Set<string>());
  useEffect(() => {
    if (ready) updateSession((current) => settle(current, liveById, flow, Date.now(), restoring.current, needs));
  }, [flow, liveById, needs, ready]);

  const item = active ? current(active) : null;
  const thread = item ? (liveById.get(item.threadId) ?? null) : null;
  const { card, fresh } = useCard(thread?.id ?? null, thread?.updatedAt ?? 0, item?.since ?? null);

  const ahead = active ? upcoming(active, 2) : [];
  const aheadKey = ahead.map((entry) => entry.threadId).join(",");
  useEffect(() => {
    for (const entry of ahead) {
      const next = liveById.get(entry.threadId);
      if (next) loadCard(rpc, next.id, next.updatedAt, entry.since).catch(() => undefined);
    }
    // aheadKey stands for `ahead`; thread updates refetch through useCard.
  }, [aheadKey, rpc]);

  const [mode, setModeState] = useState<Mode>("card");
  const modeRef = useRef<Mode>("card");
  const modeChanged = useRef(onModeChange);
  modeChanged.current = onModeChange;
  const setMode = useCallback(
    (next: Mode) => {
      modeRef.current = next;
      setModeState(next);
      modeChanged.current?.(next);
      if (next === "card") window.setTimeout(() => rootRef.current?.focus({ preventScroll: true }), 0);
    },
    [rootRef],
  );
  // A new card starts clean; a snooze sheet belonged to the last one.
  const itemKey = active ? `${active.index}:${item?.threadId ?? ""}` : "";
  const [focusComposer, setFocusComposer] = useState(0);
  const composerVisited = useRef(false);
  /** When this card's composer was first sent back for focusing itself. */
  const bouncedAt = useRef<number | null>(null);
  // Sending from the card's composer starts the thread: Done then counts it as replied.
  const [sentHere, setSentHere] = useState(false);
  const busyAtDeal = useRef(false);
  const threadBusy = thread !== null && isBusy(thread);
  useEffect(() => {
    busyAtDeal.current = threadBusy;
    setSentHere(false);
    setFocusComposer(0);
    composerVisited.current = false;
    bouncedAt.current = null;
    setEditing(false);
    if (modeRef.current === "snooze") setMode("card");
    // Only a new card resets this; threadBusy is read as of that moment.
  }, [itemKey, setMode]);
  useEffect(() => {
    if (threadBusy && !busyAtDeal.current) setSentHere(true);
  }, [threadBusy]);

  // How long the card has been on screen, for the counts: the time the window was hidden doesn't count.
  const clock = useRef({ since: 0, ms: 0 });
  useEffect(() => {
    const watch = clock.current;
    watch.ms = 0;
    watch.since = document.visibilityState === "hidden" ? 0 : Date.now();
    const toggle = () => {
      if (document.visibilityState !== "hidden") watch.since = Date.now();
      else if (watch.since !== 0) {
        watch.ms += Date.now() - watch.since;
        watch.since = 0;
      }
    };
    document.addEventListener("visibilitychange", toggle);
    return () => document.removeEventListener("visibilitychange", toggle);
  }, [itemKey]);

  useEffect(() => {
    rootRef.current?.focus({ preventScroll: true });
  }, [rootRef]);

  const [strip, setStrip] = useState<Strip | null>(null);
  useEffect(() => {
    if (strip === null) return;
    const timer = window.setTimeout(() => setStrip(null), UNDO_MS);
    return () => window.clearTimeout(timer);
  }, [strip]);
  const say = useCallback((text: string, undoable = true, error = false) => setStrip({ id: Date.now(), text, undoable, error }), []);
  const fail = useCallback((cause: unknown) => say(errorText(cause), false, true), [say]);

  // An archive waits out the undo window: bb removes an archived thread's worktree.
  const pendingArchive = useRef<{ threadId: string; timer: number } | null>(null);
  const commitArchive = useCallback(() => {
    const due = pendingArchive.current;
    if (due === null) return;
    window.clearTimeout(due.timer);
    pendingArchive.current = null;
    rpc.call("archive", { threadIds: [due.threadId] }).catch(fail);
  }, [fail, rpc]);
  useEffect(() => () => commitArchive(), [commitArchive]);

  // An answer key's reply waits out the undo window too: a sent reply can't be taken back.
  const latest = useRef({ liveById, actions });
  latest.current = { liveById, actions };
  const pendingAnswer = useRef<{ threadId: string; title: string; text: string; attentionAt: number; timer: number } | null>(null);
  const commitAnswer = useCallback(() => {
    const due = pendingAnswer.current;
    if (due === null) return;
    window.clearTimeout(due.timer);
    pendingAnswer.current = null;
    const target = latest.current.liveById.get(due.threadId);
    // The question may be gone by now: another window answered it, or the thread was woken.
    if (!target || target.status !== "idle" || target.hasPendingInteraction || target.queuedWork !== "none" || target.latestAttentionAt !== due.attentionAt) {
      reopenCard(due.threadId);
      say(`“${short(due.title)}” changed before your answer went out. Nothing was sent.`, false, true);
      return;
    }
    updateSession((current) => sealAnswer(current, due.threadId));
    rpc.call("thread_reply", { threadId: due.threadId, text: due.text }).then(
      () => {
        notifyReplyChoiceSent(due.threadId);
        if (target.isUnread) void latest.current.actions.setRead(due.threadId, true).catch(() => undefined);
      },
      () => {
        reopenCard(due.threadId);
        say(`Your answer to “${short(due.title)}” could not be sent. Its card is back in the deck.`, false, true);
      },
    );
  }, [rpc, say]);
  useEffect(() => {
    // Leaving the page or closing the deck sends what's waiting.
    window.addEventListener("pagehide", commitAnswer);
    return () => {
      window.removeEventListener("pagehide", commitAnswer);
      commitAnswer();
    };
  }, [commitAnswer]);

  const title = thread?.displayTitle ?? "this thread";
  const act = (outcome: Outcome) => {
    setResumedWith(null);
    const watch = clock.current;
    // A card the deck only steps past ("This thread is gone") wasn't handled.
    const ms = outcome === "elsewhere" ? null : watch.ms + (watch.since === 0 ? 0 : Date.now() - watch.since);
    updateSession((current) => record(current, outcome, Date.now(), ms));
    addCount(outcome, ms);
  };


  // Done can't settle a thread that still waits on you: it's passed until later instead.
  const staysWaiting = thread !== null && needs.has(thread.id) && !sentHere;
  // Threads a pass marked read, so its undo knows to mark them unread again.
  const readByLater = useRef(new Set<string>());
  const done = () => {
    if (!item || !thread) return;
    if (staysWaiting) {
      const until = laterUntil(Date.now());
      passLater(thread.id, until, thread.latestAttentionAt);
      if (thread.isUnread) readByLater.current.add(thread.id);
      else readByLater.current.delete(thread.id);
      act("later");
      say(`“${short(title)}” still waits on you. Back ${formatWhen(until)}`);
    } else {
      act(sentHere ? "replied" : "done");
      say(`Marked “${short(title)}” read`, !sentHere);
    }
    if (!thread.isUnread) return;
    return actions.setRead(thread.id, true).catch((cause) => { fail(cause); return false; });
  };
  const keep = () => {
    if (!item || !thread) return;
    act("kept");
    say(`Kept “${short(title)}” unread`, false);
    // bb marks a thread read once you use its composer; keeping it means unread.
    if (!thread.isUnread) return actions.setRead(thread.id, false).catch((cause) => { fail(cause); return false; });
  };
  const snooze = async (when: string) => {
    if (!thread) return;
    const threadId = thread.id;
    let until: number;
    try {
      until = parseWhen(when);
    } catch (cause) {
      say(errorText(cause), false, true);
      return false;
    }
    try {
      await rpc.call("snooze", { threadId, when, note: null, until });
    } catch (cause) {
      fail(cause);
      return false;
    }
    // The user can move to a different card while the request is in flight.
    if (!session || current(session)?.threadId !== threadId) return false;
    act("snoozed");
    say(`Snoozed “${short(title)}” until ${formatWhen(until)}`);
    actions.setRead(threadId, true).catch(() => undefined);
  };
  const archive = () => {
    if (!thread) return;
    commitArchive();
    pendingArchive.current = { threadId: thread.id, timer: window.setTimeout(commitArchive, UNDO_MS) };
    act("archived");
    say(`Archived “${short(title)}”`);
  };
  const draft = useComposers().some(
    ({ scope, isEmpty, isSubmitting }) => scope.kind === "thread" && scope.threadId === thread?.id && (!isEmpty || isSubmitting),
  );
  // The one question the thread's last reply asks, while it still stands: the
  // thread is idle with nothing queued and no prompt open.
  const standing = thread !== null && !sentHere && thread.status === "idle" && thread.queuedWork === "none" && !thread.hasPendingInteraction;
  const asked = standing ? (card?.move ?? null) : null;
  // "Several can go together" takes ticking: that stays with the thread's own buttons.
  const move: CardMove | null = asked !== null && keyAnswerable(asked) ? asked : null;
  // A key can answer it once the card is up to date and nothing is half-written in the composer.
  const answerable = move !== null && fresh && !draft;
  /** Answer the card's question and move on; the reply goes out when the undo line does. */
  const answer = (pick: number | "go") => {
    if (!item || !thread || move === null || !answerable) return false;
    const text = answerText(move, pick);
    if (text === null) return false;
    commitArchive();
    commitAnswer();
    pendingAnswer.current = { threadId: thread.id, title, text, attentionAt: thread.latestAttentionAt, timer: window.setTimeout(commitAnswer, UNDO_MS) };
    act("answered");
    const option = pick === "go" ? null : move.options.find((candidate) => candidate.n === pick);
    say(`Answering “${short(title)}”: ${text}${option ? ` · ${short(option.text)}` : ""}`);
    return true;
  };
  const open = (split: boolean) => {
    if (!thread) return;
    const threadId = thread.id;
    act("opened");
    commitArchive();
    commitAnswer();
    const go = () => navigate.toThread(threadId, split ? { split: true } : undefined);
    if (variant === "overlay") {
      onClose?.();
      // After the dialog unmounts and gives focus back, like the palette.
      window.setTimeout(go, 0);
    } else go();
  };
  const restore = (threadIds: string[], work: (threadId: string) => Promise<unknown>) => {
    for (const threadId of threadIds) restoring.current.add(threadId);
    void inChunks(threadIds, (threadId) =>
      work(threadId)
        .catch(fail)
        .finally(() => restoring.current.delete(threadId)),
    );
  };
  const takeBack = () => {
    if (!active) return;
    if (undoBlocked(active)) {
      say("A sent reply can't be undone.", false);
      return;
    }
    const result = undo(active, Date.now());
    if (result === null) return;
    setSession(result.session);
    setStrip(null);
    const { entry } = result;
    if (entry.kind === "bulk") {
      addCount("done", null, -entry.indices.length);
      restore(entry.indices.map((index) => active.items[index]!.threadId), (threadId) => actions.setRead(threadId, false));
      return;
    }
    const threadId = active.items[entry.index]!.threadId;
    addCount(entry.outcome, active.items[entry.index]!.ms, -1);
    if (entry.outcome === "done") restore([threadId], (id) => actions.setRead(id, false));
    if (entry.outcome === "answered" && pendingAnswer.current?.threadId === threadId) {
      // Still inside the undo window: nothing has been sent.
      window.clearTimeout(pendingAnswer.current.timer);
      pendingAnswer.current = null;
    }
    if (entry.outcome === "later") {
      endLater([threadId]);
      if (readByLater.current.delete(threadId)) restore([threadId], (id) => actions.setRead(id, false));
    }
    if (entry.outcome === "snoozed") restore([threadId], (id) => rpc.call("unsnooze", { threadId: id }).then(() => actions.setRead(id, false)));
    if (entry.outcome === "archived") {
      if (pendingArchive.current?.threadId === threadId) {
        window.clearTimeout(pendingArchive.current.timer);
        pendingArchive.current = null;
      } else restore([threadId], (id) => sdk.threads.unarchive({ threadId: id }));
    }
  };
  const readable = active ? bulkReadable(active) : [];
  const markAll = () => {
    if (!active) return;
    const threadIds = readable.map((entry) => entry.threadId);
    setResumedWith(null);
    updateSession((current) => recordBulk(current, Date.now()));
    addCount("done", null, threadIds.length);
    setMode("card");
    say(`Marked ${plural(threadIds.length, "update")} read`);
    void inChunks(threadIds, (threadId) => actions.setRead(threadId, true).catch(() => undefined));
  };
  const presets = useMemo(
    () =>
      SNOOZE_PRESETS.filter((preset) => {
        try {
          return parseWhen(preset.when) > now;
        } catch {
          return false;
        }
      }),
    [now],
  );

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Tab") composerVisited.current = true;
    const target = event.target as HTMLElement;
    if (event.key === "Escape") {
      if (inChat(target)) {
        // Out of the thread's composer, back to the deck's keys.
        event.preventDefault();
        rootRef.current?.focus({ preventScroll: true });
      } else if (mode !== "card") {
        event.preventDefault();
        event.stopPropagation();
        setMode("card");
      }
      return;
    }
    if (target.closest("input, textarea, select, [contenteditable='true']")) return;
    if (inChat(target) && target.closest(CHAT_CONTROLS)) return;
    const mod = event.metaKey || event.ctrlKey;
    if (mod && event.key.toLowerCase() === "z") {
      event.preventDefault();
      takeBack();
      return;
    }
    if (mod && event.key === "Enter" && item) {
      event.preventDefault();
      open(true);
      return;
    }
    if (mod || event.altKey) return;
    // Enter on a focused button presses it.
    if (event.key === "Enter" && target.closest("button, a")) return;
    let handled = true;
    const key = event.key;
    if (mode === "snooze" && /^[1-9]$/.test(key)) {
      const preset = presets[Number(key) - 1];
      if (preset) void snooze(preset.when);
    } else if (mode === "confirm-all" && key === "Enter") {
      markAll();
    } else if (key === "z") {
      takeBack();
    } else if (key === "?") {
      setMode(mode === "help" ? "card" : "help");
    } else if (item === null) {
      handled = false;
    } else if (mode === "card" && answerKey(key) !== null) {
      // A number or G answers the card's question; on a card without one they do nothing.
      handled = answer(answerKey(key)!);
    } else if (key === "ArrowRight" || key === "d") {
      done();
    } else if (key === "ArrowLeft" || key === "u") {
      keep();
    } else if (key === "r") {
      setFocusComposer((count) => count + 1);
    } else if (key === "s") {
      setMode("snooze");
    } else if (key === "e") {
      archive();
    } else if (key === "o" || key === "Enter") {
      open(false);
    } else if (key === "O") {
      open(true);
    } else {
      handled = false;
    }
    if (handled) {
      event.preventDefault();
      event.stopPropagation();
    }
  };

  const swipe = useSwipe({ enabled: item !== null && thread !== null && mode === "card", onDone: done, onKeep: keep, onLongPress: () => setMode("snooze") });

  const position = active ? progress(active) : null;
  const projectName = (projectId: string) => projects.find((project) => project.id === projectId);
  // What's still on its way, by name, for the end screen.
  const working = workingThreads(threads, flow, include, active).map((candidate) => short(candidate.displayTitle));
  const reviewKept = () => updateSession((current) => requeueKept(current, Date.now()));
  // Their passes end, so the cards join the deck like any arrival.
  const reviewWaiting = () => endLater(waiting.map((entry) => entry.thread.id));
  const kept = controller && active ? summary(active).kept : 0;
  const controls: DeckHandlers = {
    back: () => {
      if (editing) rootRef.current?.focus();
      else if (mode !== "card") setMode("card");
      else if (variant === "overlay") onClose?.();
      else setDismissed(true);
    },
  };
  const blocked = !ready || !active || mode === "help" || mode === "confirm-all" || !!item && !thread;
  if (controller && !blocked && !editing) {
    if (mode === "snooze") controls.preset = snooze;
    else {
      if (active.undo.length && !undoBlocked(active)) controls.undo = takeBack;
      if (!item && kept) controls.kept = reviewKept;
      if (item && thread) {
        controls.done = done;
        controls.keep = keep;
        controls.reply = () => setFocusComposer((count) => count + 1);
        controls.snooze = () => setMode("snooze");
        controls.archive = archive;
        controls.open = () => open(false);
        controls.split = () => open(true);
      }
    }
  }
  useDeckSurface(!controller || dismissed ? null : {
    threadId: thread?.id ?? null, workspaceId: scope,
    catchUp: {
      // `fresh` stays in the view for controllers that read it; arrivals join on their own.
      variant, at: position?.at ?? 0, of: position?.of ?? 0, fresh: 0, kept,
      mode: blocked ? "blocked" : editing ? "editing" : mode === "snooze" ? "snooze" : item ? "card" : "end",
      presets: mode === "snooze" ? presets : [],
    },
    handlers: controls,
    isCurrent: () => rootRef.current !== null && (session === active || blocked),
    canAnswer: !blocked && !editing && mode === "card" && !sentHere,
    answered: () => setSentHere(true),
  });

  return (
    <div
      ref={rootRef}
      tabIndex={-1}
      className="jf-catchup"
      data-variant={variant}
      onKeyDown={onKeyDown}
      onPointerDownCapture={(event) => {
        if (inChat(event.target as Element)) composerVisited.current = true;
      }}
      onFocusCapture={({ target, relatedTarget }) => {
        if (!inChat(target) || !target.matches("input, textarea, [contenteditable=true]")) return;
        // ThreadChat focuses its empty editor by itself as it mounts, sometimes twice,
        // which would take the card's keys (and mark the thread read, as using a
        // composer does). Keep them on the card until Reply, Tab or a pointer enters
        // the composer; past the settling time, a focus is someone's choice again.
        const settling = bouncedAt.current === null || performance.now() - bouncedAt.current < SETTLE_MS;
        const automatic = !composerVisited.current && !focusComposer && settling && !inChat(relatedTarget)
          && target.matches("[contenteditable=true][role=textbox]") && !target.textContent;
        if (automatic) {
          bouncedAt.current ??= performance.now();
          rootRef.current?.focus({ preventScroll: true });
        } else {
          composerVisited.current = true;
          setEditing(true);
        }
      }}
      onBlurCapture={() => setEditing(false)}
      aria-label="Catch up"
    >
      <header className="jf-catchup-bar">
        <div className="jf-catchup-heading">
          {variant === "overlay" ? (
            <>
              <Icon name="MailOpen" className="size-4" />
              <span className="jf-catchup-name">Catch up</span>
            </>
          ) : null}
          {position && position.of > 0 && item ? (
            <span className="jf-catchup-count" aria-live="polite">
              {position.at} of {position.of}
            </span>
          ) : null}
          {resumedWith !== null && item ? <span className="jf-catchup-resumed">Resuming · {resumedWith} left</span> : null}
        </div>
        <div className="jf-catchup-tools">
          {workspacesOn && selected !== null ? (
            <button
              type="button"
              className="jf-catchup-chip"
              aria-pressed={everywhere}
              title={everywhere ? `Only ${workspaceName ?? "this workspace"}` : "Include every workspace"}
              onClick={() => setEverywhere((value) => !value)}
            >
              {everywhere ? "All workspaces" : (workspaceName ?? "This workspace")}
            </button>
          ) : null}
          {readable.length > 0 && item ? (
            <button
              type="button"
              className="jf-catchup-tool"
              aria-expanded={mode === "confirm-all"}
              onClick={() => setMode(mode === "confirm-all" ? "card" : "confirm-all")}
            >
              Mark all read
            </button>
          ) : null}
          <button type="button" className="jf-catchup-icon" aria-label="Keyboard shortcuts" title="Keys (?)" onClick={() => setMode(mode === "help" ? "card" : "help")}>
            ?
          </button>
          {variant === "overlay" ? (
            <button type="button" className="jf-catchup-icon" aria-label="Close" title="Close (Esc)" onClick={onClose}>
              <Icon name="X" className="size-4" />
            </button>
          ) : null}
        </div>
        {position && position.of > 0 ? (
          <div className="jf-catchup-progress" aria-hidden="true">
            <span style={{ width: `${(position.handled / position.of) * 100}%` }} />
          </div>
        ) : null}
      </header>

      {mode === "confirm-all" && active ? (
        <div className="jf-catchup-confirm" role="alertdialog" aria-label="Mark all read">
          <span>
            Mark {plural(readable.length, "update")} read?{staysLine(pendingNeedsYou(active))}
          </span>
          <button type="button" className="jf-catchup-primary" onClick={markAll}>
            Mark read <kbd>↵</kbd>
          </button>
          <button type="button" className="jf-catchup-tool" onClick={() => setMode("card")}>
            Cancel
          </button>
        </div>
      ) : null}

      <div className="jf-catchup-stage">
        {!ready || active === null ? (
          <SkeletonRows rows={4} label="Loading Catch up" />
        ) : active.items.length === 0 ? (
          <div className="jf-catchup-end">
            <Icon name="Check" className="jf-catchup-end-icon" />
            <p className="jf-catchup-end-title">{waiting.length > 0 ? "Nothing new" : "Nothing unread"}</p>
            <p className="jf-catchup-end-detail">{working.length > 0 ? workingLine(working) : waiting.length > 0 ? "Nothing has moved since you last looked." : "You're all caught up."}</p>
            {waiting.length > 0 ? (
              <div className="jf-catchup-end-actions">
                <StillWaiting count={waiting.length} onReview={reviewWaiting} />
              </div>
            ) : null}
          </div>
        ) : item === null ? (
          <EndScreen
            session={active}
            working={working}
            waiting={waiting.length}
            onKept={reviewKept}
            onWaiting={reviewWaiting}
            onClose={variant === "overlay" ? onClose : undefined}
          />
        ) : thread === null ? (
          <div className="jf-catchup-end">
            <p className="jf-catchup-end-title">This thread is gone</p>
            <button type="button" className="jf-catchup-primary" onClick={() => act("elsewhere")}>
              Next
            </button>
          </div>
        ) : (
          <CardView
            key={`${active.index}:${thread.id}`}
            chatVariant={variant === "page" ? "full" : "compact"}
            thread={thread}
            item={item}
            since={card?.since}
            flow={flow}
            now={now}
            nowEnabled={nowEnabled}
            project={projectName(thread.projectId)?.name ?? null}
            parent={thread.parentThreadId === null ? null : (liveById.get(thread.parentThreadId)?.displayTitle ?? null)}
            sentHere={sentHere}
            move={move}
            answerable={answerable}
            report={card?.report ?? null}
            onAnswer={answer}
            later={staysWaiting}
            focusComposer={focusComposer}
            swipe={swipe}
            onOpen={() => open(false)}
          />
        )}
      </div>

      {item && thread && mode === "snooze" ? (
        <div className="jf-catchup-sheet" role="group" aria-label="Snooze until">
          <span className="jf-catchup-sheet-label">Snooze until</span>
          <div className="jf-catchup-presets">
            {presets.map((preset, index) => (
              <button key={preset.when} type="button" className="jf-catchup-tool" onClick={() => void snooze(preset.when)}>
                <kbd>{index + 1}</kbd> {preset.label}
              </button>
            ))}
          </div>
          <form
            className="jf-catchup-custom"
            onSubmit={(event) => {
              event.preventDefault();
              const value = new FormData(event.currentTarget).get("when");
              if (typeof value === "string" && value.trim() !== "") void snooze(value.trim());
            }}
          >
            <input name="when" placeholder="3d, fri, 2026-10-12…" aria-label="Custom snooze time" />
            <button type="submit" className="jf-catchup-tool">
              Snooze
            </button>
          </form>
        </div>
      ) : null}
      {mode === "help" ? <KeyHelp /> : null}

      {item && thread ? (
        <footer className="jf-catchup-actions">
          <ActionButton label="Keep unread" short="Keep" keyHint="←" icon="ArrowLeft" fallback="RotateCcw" onClick={keep} title="Keep unread and go on (← or U)" />
          <span className="jf-catchup-actions-middle">
            <ActionButton label="Snooze" keyHint="S" icon="Clock" fallback="Square" pressed={mode === "snooze"} onClick={() => setMode(mode === "snooze" ? "card" : "snooze")} title="Snooze (S, or long-press)" />
            <ActionButton label="Archive" keyHint="E" icon="Archive" onClick={archive} title="Archive (E)" />
            <ActionButton wideOnly label="Reply" keyHint="R" icon="CornerDownLeft" onClick={() => setFocusComposer((count) => count + 1)} title="Write in the thread (R)" />
            <ActionButton wideOnly label="Open" keyHint="O" icon="ExternalLink" fallback="PanelRight" onClick={() => open(false)} title="Open the thread (O; ⇧O in a split)" />
          </span>
          <button
            type="button"
            className="jf-catchup-action jf-catchup-done"
            aria-label={staysWaiting ? "Later" : "Done"}
            onClick={done}
            title={staysWaiting ? "Leave it waiting and go on: it comes back in the morning, or when the thread moves (→ or D)" : "Mark read and go on (→ or D)"}
          >
            <Icon name={staysWaiting ? "Clock" : "Check"} fallback="Check" className="jf-catchup-narrow size-4" aria-hidden />
            {staysWaiting ? "Later" : "Done"} <kbd>→</kbd>
          </button>
        </footer>
      ) : null}

      {strip ? (
        <div className={cn("jf-catchup-strip", strip.error && "jf-catchup-strip-error")} role="status" key={strip.id}>
          <span>{strip.text}</span>
          {strip.undoable && !strip.error ? (
            <button type="button" onClick={takeBack}>
              Undo <kbd>Z</kbd>
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/**
 * A key hint and the label on wide screens; an icon and a short label on phones. The label
 * stays the accessible name. wideOnly buttons leave phones, which have the title for Open
 * and the composer for Reply.
 */
function ActionButton({
  wideOnly,
  label,
  short,
  keyHint,
  icon,
  fallback,
  title,
  pressed,
  onClick,
}: {
  wideOnly?: boolean;
  label: string;
  /** The label on phones, when the full one is too long for a row of four. */
  short?: string;
  keyHint: string;
  icon: string;
  fallback?: string;
  title: string;
  pressed?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      className={cn("jf-catchup-action", wideOnly && "jf-catchup-wide-only")}
      aria-label={label}
      aria-pressed={pressed}
      title={title}
      onClick={onClick}
    >
      <kbd>{keyHint}</kbd>
      <Icon name={icon} fallback={fallback} className="jf-catchup-narrow size-4" aria-hidden />
      <span className="jf-catchup-wide">{label}</span>
      <span className="jf-catchup-narrow jf-catchup-short" aria-hidden="true">
        {short ?? label}
      </span>
    </button>
  );
}

/** Under an empty deck: what's still to come, so the screen isn't mistaken for the end of it. */
const staysLine = (count: number) =>
  count === 0 ? "" : count === 1 ? " The thread that needs you stays." : ` The ${count} that need you stay.`;
const pendingNeedsYou = (active: Session) => active.items.filter((entry) => entry.outcome === null && entry.needs).length;

async function inChunks(ids: readonly string[], run: (id: string) => Promise<unknown>) {
  for (let index = 0; index < ids.length; index += 8) await Promise.allSettled(ids.slice(index, index + 8).map(run));
}

// --- one card ------------------------------------------------------------------------

/** What changed since you last read it, and when it last moved: "2 new turns · 1 prompt from you · 5m ago". One time, not two. */
export function sinceLine(item: CatchUpItem, since: Since | undefined, latestAt: number, now: number): string {
  const when = ago(latestAt, now);
  if (item.since === null) return `New to you · ${when}`;
  if (since === undefined) return when;
  const parts: string[] = [];
  const more = since.more ? "+" : "";
  if (since.turns > 0) parts.push(`${since.turns}${more} new turn${since.turns === 1 && !more ? "" : "s"}`);
  if (since.yourPrompts > 0) parts.push(`${plural(since.yourPrompts, "prompt")} from you`);
  if (since.otherPrompts > 0) parts.push(`${since.otherPrompts} automated`);
  return [...parts, when].join(" · ");
}

function CardView({
  chatVariant,
  thread,
  item,
  since,
  flow,
  now,
  nowEnabled,
  project,
  parent,
  sentHere,
  move,
  answerable,
  report,
  onAnswer,
  later,
  focusComposer,
  swipe,
  onOpen,
}: {
  chatVariant: "full" | "compact";
  thread: PluginSidebarThread;
  item: CatchUpItem;
  since: Since | undefined;
  flow: FlowState | null;
  now: number;
  nowEnabled: boolean;
  project: string | null;
  /** The thread this one runs under, for a subthread's card. */
  parent: string | null;
  sentHere: boolean;
  /** The one question the last reply asks, with its options. */
  move: CardMove | null;
  /** A key or a click can answer it now. */
  answerable: boolean;
  /** The last reply's status report. */
  report: CardData["report"];
  onAnswer: (pick: number | "go") => unknown;
  /** Done would leave it waiting: the swipe says Later. */
  later: boolean;
  focusComposer: number;
  swipe: Swipe;
  onOpen: () => void;
}) {
  const pullRequest = useBranchPr(thread.environment?.id);
  const prs = threadPrs(flow?.threadPrs[thread.id], pullRequest);
  const busy = thread.status === "active" || thread.status === "starting";
  const status = rowStatus(thread, busy, flow?.watching[thread.id], prs, runInfo(flow?.running[thread.id], now));
  const lastRead = item.since;
  const merged = (flow?.threadPrs[thread.id] ?? []).filter((pr) => lastRead !== null && (pr.mergedAt ?? 0) > lastRead);
  // Open PRs first; merged and closed ones fold away (a long-running thread can have dozens).
  const open = prs.filter((pr) => pr.state === "open" || pr.state === "draft");
  const [allPrs, setAllPrs] = useState(false);
  const shownPrs = allPrs ? prs : open;
  // The sidebar's own words for why it waits: "Sign in to continue", "Due today · Waiting for your answer".
  const reason = triageReason(thread, undefined, false, { state: flow, nowEnabled, now });
  const waitedFor = item.needs && flow ? waited(now - entryFor(sidebarNowThread(thread, false), flow, now).since) : null;
  return (
    <article className="jf-catchup-card" data-tier={item.tier} style={swipe.style} data-swiping={swipe.dx !== 0 || undefined}>
      {swipe.dx !== 0 ? (
        <span className="jf-catchup-swipe-hint" data-side={swipe.dx > 0 ? "done" : "kept"} aria-hidden="true">
          {swipe.dx > 0 ? (later ? "Later" : "Read") : "Keep unread"}
        </span>
      ) : null}
      {/* Swipes start on the summary; the thread below scrolls and selects as usual. */}
      <div className="jf-catchup-summary" {...swipe.handlers}>
        <header className="jf-catchup-card-head">
          <div className="jf-catchup-meta">
            <StatusIcon status={status} />
            <span className={cn("jf-catchup-tier", item.needs && "jf-catchup-tier-needs")}>{reason?.text ?? TIER_LABEL[item.tier]}</span>
            {project ? <span className="jf-catchup-project">{project}</span> : null}
            {parent ? <span className="jf-catchup-project" title="The thread this one runs under">in {parent}</span> : null}
            <span className="jf-catchup-since" title={item.since === null ? undefined : `Last read ${ago(item.since, now)}`}>
              {item.unread || waitedFor === null ? sinceLine(item, since, thread.latestAttentionAt, now) : `You've read this · waiting ${waitedFor}`}
              {merged.length > 0 ? ` · ${merged.map((pr) => `#${pr.number} merged`).join(" · ")}` : ""}
            </span>
          </div>
          <h2 className="jf-catchup-title">
            <button type="button" className="jf-catchup-title-open" title="Open the thread (O)" onClick={onOpen}>
              {thread.displayTitle}
              <Icon name="ArrowUpRight" className="jf-catchup-narrow jf-catchup-title-go size-3.5" aria-hidden />
            </button>
          </h2>
        </header>
        {sentHere ? (
          <p className="jf-catchup-notice" role="status">
            Sent. Done <kbd>→</kbd> marks it read and moves on; the agent keeps working.
          </p>
        ) : item.tier === 0 ? (
          <p className="jf-catchup-callout">{thread.indicatorLabel ?? "Waiting for your answer"}. Answer in the thread below.</p>
        ) : item.tier === 1 ? (
          <p className="jf-catchup-callout jf-catchup-callout-error">{thread.indicatorLabel ?? "The last turn failed"}. Retry from the thread below.</p>
        ) : null}
        {/* What the last reply reports. Next gives way to the question when there is one. */}
        {report && !sentHere && (report.done || report.blocked || (move === null && report.next)) ? (
          <dl className="jf-catchup-report">
            {report.done ? <ReportLine label="Done" text={report.done} /> : null}
            {report.blocked ? <ReportLine label="Blocked" text={report.blocked} /> : null}
            {move === null && report.next ? <ReportLine label="Next" text={report.next} /> : null}
          </dl>
        ) : null}
        {move ? <AnswerOptions move={move} enabled={answerable} onAnswer={onAnswer} /> : null}
        {prs.length > 0 ? (
          <div className="jf-catchup-prs" data-closed-only={open.length === 0 || undefined}>
            {shownPrs.length > 0 ? <PrList prs={shownPrs} compact /> : null}
            {prs.length > open.length ? (
              <button
                type="button"
                className="jf-catchup-link"
                aria-label={allPrs ? "Only open PRs" : plural(prs.length - open.length, "merged or closed PR")}
                onClick={() => setAllPrs((value) => !value)}
              >
                {allPrs ? "Only open" : `+${prs.length - open.length} closed`}
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
      <div className="jf-catchup-chat">
        <ThreadChat threadId={thread.id} variant={chatVariant} layout="contained" focusRequest={focusComposer || undefined} />
      </div>
    </article>
  );
}

function ReportLine({ label, text }: { label: string; text: string }) {
  return (
    <div className="jf-catchup-report-line">
      <dt>{label}</dt>
      <dd title={text}>{text}</dd>
    </div>
  );
}

/**
 * The question the thread's last reply asks, at the top of the card: one button
 * per option, with the key that sends it. A number answers with that option
 * (or runs only that step), G runs every step of a go-list.
 */
function AnswerOptions({ move, enabled, onAnswer }: { move: CardMove; enabled: boolean; onAnswer: (pick: number | "go") => unknown }) {
  const go = move.mode === "go";
  // One step to run: Go is the whole answer, so it carries the step's text.
  const oneStep = go && move.options.length === 1 ? move.options[0]! : null;
  return (
    <div className="jf-catchup-answer" role="group" aria-label={go ? "Next steps" : "Your answer"}>
      {move.title ? <p className="jf-catchup-ask">{move.title}</p> : null}
      <div className="jf-catchup-options">
        {(oneStep ? [] : move.options).map((option) => (
          <button
            key={option.n}
            type="button"
            className="jf-catchup-option"
            disabled={!enabled}
            data-recommended={option.recommended || undefined}
            aria-label={`${go ? "Run only step" : "Answer"} ${option.n}: ${option.text}`}
            title={`${go ? `Run only this step (go ${option.n})` : `Answer ${option.n}`} and go on${option.n <= 9 ? ` (${option.n})` : ""}: ${option.text}`}
            onClick={() => onAnswer(option.n)}
          >
            <span className="jf-catchup-option-n" aria-hidden="true">{option.n}</span>
            <span className="jf-catchup-option-text">{option.text}</span>
            {option.recommended ? <span className="jf-catchup-option-tag">Recommended</span> : null}
          </button>
        ))}
        {go ? (
          <button
            type="button"
            className="jf-catchup-option jf-catchup-option-go"
            disabled={!enabled}
            aria-label={oneStep ? `Go: ${oneStep.text}` : `Go: run all ${move.options.length} steps`}
            title="Reply go and go on (G)"
            onClick={() => onAnswer("go")}
          >
            <span className="jf-catchup-option-n" aria-hidden="true">G</span>
            <span className="jf-catchup-option-text">{oneStep ? `Go: ${oneStep.text}` : `Go: all ${move.options.length} steps`}</span>
          </button>
        ) : null}
      </div>
    </div>
  );
}

/** The cards passed until later, with the way to go through them now. */
function StillWaiting({ count, onReview }: { count: number; onReview: () => void }) {
  return count === 0 ? null : (
    <button type="button" className="jf-catchup-tool" onClick={onReview}>
      Go through the {count} still waiting on you
    </button>
  );
}

function EndScreen({
  session: done,
  working,
  waiting,
  onKept,
  onWaiting,
  onClose,
}: {
  session: Session;
  /** Titles of the threads still working, which join the deck when they finish. */
  working: readonly string[];
  /** Threads passed until later that still wait on you. */
  waiting: number;
  onKept: () => void;
  onWaiting: () => void;
  onClose?: () => void;
}) {
  const counts = summary(done);
  const pace = paceLine(deckPace(done), countsOver(useCounts(), Date.now(), 7));
  const parts = (
    [
      ["read", counts.done],
      ["replied", counts.replied + counts.answered],
      ["left waiting", counts.later],
      ["kept unread", counts.kept],
      ["snoozed", counts.snoozed],
      ["archived", counts.archived],
      ["opened", counts.opened],
      ["read elsewhere", counts.elsewhere],
    ] as const
  ).filter(([, count]) => count > 0);
  return (
    <div className="jf-catchup-end">
      <Icon name="Check" className="jf-catchup-end-icon" />
      <p className="jf-catchup-end-title">{working.length > 0 || waiting > 0 ? "Caught up for now" : "You're all caught up"}</p>
      {parts.length > 0 ? <p className="jf-catchup-end-detail">{parts.map(([label, count]) => `${count} ${label}`).join(" · ")}</p> : null}
      {working.length > 0 ? <p className="jf-catchup-end-detail">{workingLine(working)}</p> : null}
      {pace ? (
        <p className="jf-catchup-end-pace" title="Counted in this browser only">
          {pace}
        </p>
      ) : null}
      <div className="jf-catchup-end-actions">
        <StillWaiting count={waiting} onReview={onWaiting} />
        {counts.kept > 0 ? (
          <button type="button" className="jf-catchup-tool" onClick={onKept}>
            Go through the {counts.kept} you kept unread
          </button>
        ) : null}
        {onClose ? (
          <button type="button" className="jf-catchup-tool" onClick={onClose}>
            Close
          </button>
        ) : null}
      </div>
    </div>
  );
}

const KEYS: ReadonlyArray<[string, string]> = [
  ["→  D", "Done: mark read, next. Later on a thread that still waits on you"],
  ["←  U", "Keep unread, next"],
  ["1–9  G", "Answer the card's question with that option, or Go, and move on"],
  ["R", "Write in the thread (Esc returns to these keys)"],
  ["S", "Snooze (or long-press a card)"],
  ["E", "Archive"],
  ["O  ↵", "Open the thread (⇧O or ⌘↵ in a split)"],
  ["Z", "Undo"],
  ["Esc", "Back, then close"],
];

function KeyHelp() {
  return (
    <div className="jf-catchup-sheet jf-catchup-help" role="note" aria-label="Keyboard shortcuts">
      <dl>
        {KEYS.map(([keys, label]) => (
          <div key={keys}>
            <dt>
              <kbd>{keys}</kbd>
            </dt>
            <dd>{label}</dd>
          </div>
        ))}
      </dl>
      <p className="jf-catchup-muted">On touch screens, swipe a card's heading right for Done and left to keep it unread, long-press it to snooze, and tap the title to open.</p>
    </div>
  );
}

// --- swipe ---------------------------------------------------------------------------

type Swipe = {
  dx: number;
  style: CSSProperties | undefined;
  handlers: {
    onPointerDown: (event: ReactPointerEvent<HTMLElement>) => void;
    onPointerMove: (event: ReactPointerEvent<HTMLElement>) => void;
    onPointerUp: (event: ReactPointerEvent<HTMLElement>) => void;
    onPointerCancel: () => void;
  };
};

/** Touch and pen only: the mouse keeps selecting text. Long-press opens snooze. */
function useSwipe({ enabled, onDone, onKeep, onLongPress }: { enabled: boolean; onDone: () => void; onKeep: () => void; onLongPress: () => void }): Swipe {
  const [dx, setDx] = useState(0);
  const start = useRef<{ x: number; y: number; at: number; width: number; horizontal: boolean | null; pressed: number | null } | null>(null);
  const latest = useRef({ onDone, onKeep, onLongPress });
  latest.current = { onDone, onKeep, onLongPress };
  const reset = useCallback(() => {
    if (start.current?.pressed != null) window.clearTimeout(start.current.pressed);
    start.current = null;
    setDx(0);
  }, []);
  useEffect(() => reset, [reset]);
  return {
    dx,
    style: dx === 0 ? undefined : { transform: `translateX(${dx}px) rotate(${(dx / 40).toFixed(2)}deg)` },
    handlers: {
      onPointerDown: (event) => {
        if (!enabled || event.pointerType === "mouse") return;
        if ((event.target as HTMLElement).closest("button, a, input, textarea, summary")) return;
        const pressed = window.setTimeout(() => {
          if (start.current && start.current.horizontal === null) {
            reset();
            navigator.vibrate?.(10);
            latest.current.onLongPress();
          }
        }, 500);
        start.current = { x: event.clientX, y: event.clientY, at: event.timeStamp, width: event.currentTarget.clientWidth, horizontal: null, pressed };
      },
      onPointerMove: (event) => {
        const begun = start.current;
        if (begun === null) return;
        const moveX = event.clientX - begun.x;
        const moveY = event.clientY - begun.y;
        if (begun.horizontal === null && Math.hypot(moveX, moveY) > 8) {
          begun.horizontal = Math.abs(moveX) > Math.abs(moveY);
          if (begun.pressed !== null) window.clearTimeout(begun.pressed);
          begun.pressed = null;
          if (!begun.horizontal) {
            // A vertical drag scrolls the reply instead.
            start.current = null;
            return;
          }
          event.currentTarget.setPointerCapture?.(event.pointerId);
        }
        if (begun.horizontal) setDx(moveX);
      },
      onPointerUp: (event) => {
        const begun = start.current;
        if (begun === null) return;
        const moveX = event.clientX - begun.x;
        const velocity = moveX / Math.max(1, event.timeStamp - begun.at);
        const outcome = begun.horizontal ? swipeOutcome(moveX, begun.width, velocity) : null;
        reset();
        if (outcome === "done") latest.current.onDone();
        if (outcome === "kept") latest.current.onKeep();
      },
      onPointerCancel: reset,
    },
  };
}
