// The browser owns the visible view. A controller can invoke only actions
// advertised for this exact revision of it. Nothing here survives a reload.
import { z } from "zod";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { nextMoves, parseDecisionOptions, type DecisionGroup } from "./decisions";

const actionSchema = z.enum([
  "catch-up", "next", "panes", "your-move", "radar", "focus", "snooze", "prs", "pane-status", "palette", "dashboard",
  "back", "undo", "keep", "done", "open", "split", "reply", "archive", "preset", "fresh", "kept", "answer",
]);
export type DeckAction = z.infer<typeof actionSchema>;
const count = z.number().int().nonnegative();
const id = z.string().min(1).max(128);
export const deckViewSchema = z.object({
  threadId: id.nullable(),
  updatedAt: z.number().nullable(),
  workspaceId: id.nullable(),
  createdRowOrder: z.boolean().optional(),
  count: count.nullable(),
  inFocus: z.boolean(),
  panes: z.object({ index: count, total: count }).nullable(),
  actions: z.array(actionSchema).max(32),
  catchUp: z.object({
    variant: z.enum(["page", "overlay"]),
    mode: z.enum(["card", "snooze", "editing", "end", "blocked"]),
    at: count, of: count, fresh: count, kept: count,
    presets: z.array(z.object({ label: id, when: id })).max(9),
  }).nullable(),
});
export type DeckView = z.infer<typeof deckViewSchema>;
const request = z.object({ id, token: id });
const ok = z.object({ ok: z.boolean() });
export const deckContract = {
  deck_report: { input: z.object({ client: id, revision: count, view: deckViewSchema.nullable() }), output: ok },
  deck_take: { input: request, output: z.object({ action: actionSchema, value: z.string().max(256) }).nullable() },
  deck_ack: { input: request.extend({ ok: z.boolean() }), output: ok },
};
type Report = z.infer<typeof deckContract.deck_report.input>;
type Target = DeckView & { token: string };
type Pending = {
  id: string;
  token: string;
  action: DeckAction;
  value: string;
  claimed: boolean;
  created: number;
  finish(ok: boolean): void;
};
type ResolveThread = (action: "next" | "your-move" | "radar", view: DeckView) => Promise<string | null>;

// Echo only a selection from the current list, never arbitrary controller text.
function answer(group: DecisionGroup, value: string): string {
  if (group.mode === "go" && value === "go") return value;
  if (value.length > 64 || !/^\d+(,\d+)*$/.test(value)) throw new Error("Invalid selection.");
  const selected = value.split(",").map(Number);
  if ((group.mode === "choice" && selected.length !== 1) || new Set(selected).size !== selected.length ||
      selected.some((n) => !group.options.some((option) => option.n === n))) throw new Error("Invalid selection.");
  const numbers = selected.sort((a, b) => a - b).join(",");
  if (group.mode !== "go") return numbers;
  return selected.length === group.options.length ? "go" : `go ${numbers}`;
}

export function createDeckControl(bb: BbPluginApi, enabled: boolean, bump: () => void, resolveThread: ResolveThread) {
  const reports = new Map<string, Report & { at: number; used: boolean }>();
  let pending: Pending | null = null;
  let serial = 0;
  const tokenOf = ({ client, revision }: Report) => `${client}.${revision}`;
  // Keep tombstones briefly so a late packet cannot undo a blur. Multiple
  // foreground clients on different machines are ambiguous.
  function current(): Target | null {
    let result: Target | null = null;
    for (const report of reports.values()) {
      if (Date.now() - report.at > 35_000 || !report.view) continue;
      if (result || report.used) return null;
      result = { ...report.view, token: tokenOf(report) };
    }
    return result;
  }

  let cache: { key: string; options: ReturnType<typeof parseDecisionOptions>; groups: DecisionGroup[] } | null = null;
  async function read(threadId: string | null, controller: boolean, refresh: boolean) {
    const thread = !threadId ? null : controller
      ? (await bb.sdk.threads.list({ threadIds: [threadId], limit: 1, offset: 0 }))[0]
      : await bb.sdk.threads.get({ threadId }).catch(() => null);
    if (!thread || thread.status !== "idle") return { thread, choices: null };
    const key = `${thread.id}:${thread.updatedAt}`;
    if (refresh || cache?.key !== key) {
      const result = await bb.sdk.threads.output({ threadId: thread.id }).catch(() => null);
      if (!result) return { thread, choices: null };
      const text = result.output ?? "";
      cache = { key, options: parseDecisionOptions(text), groups: nextMoves(text) };
    }
    return { thread, choices: cache };
  }
  async function decisionsFor(threadId: string | null, view?: DeckView, refresh = false) {
    const { thread, choices } = await read(threadId, !!view, refresh);
    const eligible = view?.actions.includes("answer") && thread && "hasPendingInteraction" in thread && !thread.hasPendingInteraction &&
      thread.archivedAt === null && thread.deletedAt === null && thread.visibility === "visible" && thread.queuedWork === "none" && thread.updatedAt === view.updatedAt;
    const decision = eligible && choices?.groups.length === 1 ? choices.groups[0] : null;
    return {
      threadId: thread?.id ?? null, title: thread?.title ?? null, status: thread?.status ?? null,
      options: view ? [] : choices?.options ?? [],
      ...(view ? { decision } : {}),
    };
  }

  async function press(token: string, name: string, arg = "") {
    const action = actionSchema.parse(name);
    const view = current();
    if (!enabled || !view || view.token !== token || !view.actions.includes(action) || pending) {
      throw new Error("Controller unavailable or view changed.");
    }
    let value = "";
    if (action === "answer") {
      const { decision } = await decisionsFor(view.threadId, view, true);
      if (!decision) throw new Error("This question is no longer available.");
      value = answer(decision, arg);
    } else if (action === "preset") {
      if (!view.catchUp?.presets.some(({ when }) => when === arg)) throw new Error("Snooze preset unavailable.");
      value = arg;
    } else if (action === "next" || action === "your-move" || action === "radar") {
      value = (await resolveThread(action, view)) ?? "";
      if (!value) throw new Error("Queue is empty.");
    }
    if (!enabled || current()?.token !== token || pending) throw new Error("View changed.");
    // Publish only a wake-up. A disconnected client cannot apply an old
    // signal later, and a duplicate delivery cannot claim the request twice.
    const id = String(++serial);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => finish(false), 4_000);
      function finish(ok: boolean) {
        clearTimeout(timer);
        pending = null;
        if (ok) resolve();
        else reject(new Error("Action not confirmed. Check BB before trying again."));
      }
      pending = { id, token, action, value, created: Date.now(), claimed: false, finish };
      try {
        bb.realtime.publish("jb-flow-deck", { id, token });
      } catch {
        finish(false);
      }
    });
  }

  function reset() {
    reports.clear();
    pending?.finish(false);
  }
  bb.onDispose(reset);
  return {
    current, press, decisionsFor,
    configure(next: boolean) {
      if (enabled === next) return;
      enabled = next;
      reset();
      bump();
    },
    rpc: {
      deck_report(report: Report) {
        if (!enabled) return { ok: false };
        const previous = reports.get(report.client);
        if (previous && report.revision <= previous.revision) {
          if (report.revision === previous.revision) {
            const expired = Date.now() - previous.at > 35_000;
            previous.at = Date.now();
            if (expired) bump();
          }
          return { ok: true };
        }
        reports.set(report.client, { ...report, at: Date.now(), used: false });
        for (const [key, entry] of reports) if (Date.now() - entry.at > 120_000) reports.delete(key);
        bump();
        return { ok: true };
      },
      deck_take({ id, token }: z.infer<typeof request>) {
        if (!pending || pending.claimed || id !== pending.id || token !== pending.token || current()?.token !== token) return null;
        if (Date.now() - pending.created > 2_000) {
          pending.finish(false);
          return null;
        }
        pending.claimed = true;
        const owner = [...reports.values()].find((entry) => tokenOf(entry) === token)!;
        owner.used = true;
        return { action: pending.action, value: pending.value };
      },
      deck_ack({ id, token, ok }: z.infer<typeof deckContract.deck_ack.input>) {
        if (!pending?.claimed || pending.id !== id || pending.token !== token) return { ok: false };
        pending.finish(ok);
        return { ok: true };
      },
    },
  };
}
