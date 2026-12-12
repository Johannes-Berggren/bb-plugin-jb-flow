// Dialogs opened from the sidebar, rows and commands: snooze, tags, rename,
// sections, confirmations, deadlines and the Focus limit.
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { ThreadTitle, useRpc } from "@get-bb/plugin-sdk/app";
import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "./server";
import { useSidebarThreadActions } from "./thread-actions";
import { DUE_PRESETS, SNOOZE_PRESETS, formatDue, formatWhen, parseDue, parseWhen } from "./when";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { useFlowState, errorText } from "./flow-state";
// --- dialogs --------------------------------------------------------------------

export function SnoozeDialog({
  threadId,
  threadIds,
  open,
  onOpenChange,
  onDone,
}: {
  threadId: string;
  /** Several threads at once (a sidebar selection); `threadId` is then the first. */
  threadIds?: readonly string[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** After every thread is snoozed. */
  onDone?: () => void;
}) {
  const { rpc, state } = useFlowState();
  const ids = threadIds && threadIds.length > 0 ? threadIds : [threadId];
  const many = ids.length > 1;
  const current = many ? undefined : state?.snoozes[threadId];
  const [note, setNote] = useState("");
  const [custom, setCustom] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  useEffect(() => {
    if (open) {
      setNote(current?.note ?? "");
      setCustom("");
      setError(null);
    }
  }, [open, current?.note]);

  const run = async (action: () => Promise<unknown>) => {
    setPending(true);
    setError(null);
    try {
      await action();
      onOpenChange(false);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setPending(false);
    }
  };
  const snooze = (when: string) =>
    run(async () => {
      const results = await Promise.allSettled(
        ids.map((id) =>
          rpc.call("snooze", {
            threadId: id,
            when,
            note: note.trim() === "" ? null : note,
            until: parseWhen(when),
          }),
        ),
      );
      const failed = results.filter((result) => result.status === "rejected");
      if (failed.length === results.length) throw (failed[0] as PromiseRejectedResult).reason;
      if (failed.length > 0) toast.error(`Couldn't snooze ${failed.length} of ${results.length} threads.`);
      onDone?.();
    });

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-sm">
        <DialogHeader>
          <DialogTitle>{many ? `Snooze ${ids.length} threads` : "Snooze thread"}</DialogTitle>
          <DialogDescription>
            {current
              ? `Snoozed until ${formatWhen(current.until)}.`
              : many
                ? "Hide them until later. They come back unread."
                : "Hide it until later. It comes back unread."}
          </DialogDescription>
        </DialogHeader>
        <div className="grid grid-cols-2 gap-2">
          {SNOOZE_PRESETS.map((preset) => (
            <Button
              key={preset.when}
              variant="outline"
              size="sm"
              disabled={pending}
              onClick={() => snooze(preset.when)}
            >
              {preset.label}
            </Button>
          ))}
        </div>
        <form
          className="flex gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (custom.trim() !== "") void snooze(custom.trim());
          }}
        >
          <Input
            value={custom}
            onChange={(event) => setCustom(event.target.value)}
            placeholder="3d, fri, 2026-10-12…"
            aria-label="Custom snooze time"
          />
          <Button
            type="submit"
            size="sm"
            disabled={pending || custom.trim() === ""}
          >
            Snooze
          </Button>
        </form>
        <Input
          value={note}
          onChange={(event) => setNote(event.target.value)}
          placeholder="Optional: prompt to send on wake-up"
          aria-label="Wake-up prompt"
        />
        {error === null ? null : (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
        {current ? (
          <DialogFooter>
            <Button
              variant="ghost"
              size="sm"
              disabled={pending}
              onClick={() => run(() => rpc.call("unsnooze", { threadId }))}
            >
              Wake now
            </Button>
          </DialogFooter>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

export function TagDialog({
  threadId,
  tags,
  knownTags,
  onClose,
}: {
  threadId: string;
  tags: readonly string[];
  knownTags: readonly string[];
  onClose: () => void;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const [draft, setDraft] = useState<string[]>([...tags]);
  const [input, setInput] = useState("");
  const toggle = (tag: string) =>
    setDraft((current) =>
      current.includes(tag)
        ? current.filter((value) => value !== tag)
        : [...current, tag],
    );
  const save = async () => {
    const next =
      input.trim() === "" ? draft : [...new Set([...draft, input.trim()])];
    await rpc.call("tags_set", { threadId, tags: next });
    onClose();
  };
  const options = [...new Set([...knownTags, ...draft])].sort();
  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogContent className="max-w-sm">
        <DialogHeader>
          <DialogTitle>Tags</DialogTitle>
        </DialogHeader>
        <div className="flex flex-wrap gap-1.5">
          {options.map((tag) => (
            <button
              key={tag}
              type="button"
              aria-pressed={draft.includes(tag)}
              onClick={() => toggle(tag)}
              className={cn(
                "jf-tag-option rounded-full border px-2 py-0.5 text-xs",
                draft.includes(tag)
                  ? "border-foreground bg-foreground text-background"
                  : "border-border text-muted-foreground",
              )}
            >
              {tag}
            </button>
          ))}
        </div>
        <form
          className="flex gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
        >
          <Input
            value={input}
            onChange={(event) => setInput(event.target.value)}
            placeholder="New tag"
            aria-label="New tag"
          />
          <Button type="submit" size="sm">
            Save
          </Button>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** Adds tags to several threads at once; each keeps the tags it has. */
export function BulkTagDialog({
  threadIds,
  tagsOf,
  knownTags,
  onClose,
  onDone,
}: {
  threadIds: readonly string[];
  tagsOf: (threadId: string) => readonly string[];
  knownTags: readonly string[];
  onClose: () => void;
  onDone?: () => void;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const [chosen, setChosen] = useState<string[]>([]);
  const [input, setInput] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const toggle = (tag: string) => setChosen((current) => (current.includes(tag) ? current.filter((value) => value !== tag) : [...current, tag]));
  const save = async () => {
    const adding = [...new Set([...chosen, ...(input.trim() === "" ? [] : [input.trim()])])];
    if (adding.length === 0) return;
    setPending(true);
    setError(null);
    const results = await Promise.allSettled(
      threadIds.map((threadId) => rpc.call("tags_set", { threadId, tags: [...new Set([...tagsOf(threadId), ...adding])] })),
    );
    setPending(false);
    const failed = results.filter((result) => result.status === "rejected").length;
    if (failed === results.length) {
      setError(errorText((results[0] as PromiseRejectedResult).reason));
      return;
    }
    if (failed > 0) toast.error(`Couldn't tag ${failed} of ${results.length} threads.`);
    onDone?.();
    onClose();
  };
  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogContent className="max-w-sm">
        <DialogHeader>
          <DialogTitle>Tag {threadIds.length} threads</DialogTitle>
          <DialogDescription>Adds the tags you pick to each. Tags they already have stay.</DialogDescription>
        </DialogHeader>
        {knownTags.length > 0 ? (
          <div className="flex flex-wrap gap-1.5">
            {knownTags.map((tag) => (
              <button
                key={tag}
                type="button"
                aria-pressed={chosen.includes(tag)}
                onClick={() => toggle(tag)}
                className={cn(
                  "jf-tag-option rounded-full border px-2 py-0.5 text-xs",
                  chosen.includes(tag) ? "border-foreground bg-foreground text-background" : "border-border text-muted-foreground",
                )}
              >
                {tag}
              </button>
            ))}
          </div>
        ) : null}
        <form
          className="flex gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
        >
          <Input value={input} onChange={(event) => setInput(event.target.value)} placeholder="New tag" aria-label="New tag" />
          <Button type="submit" size="sm" disabled={pending || (chosen.length === 0 && input.trim() === "")}>
            Add
          </Button>
        </form>
        {error === null ? null : (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
      </DialogContent>
    </Dialog>
  );
}

export function RenameDialog({
  thread,
  onClose,
}: {
  thread: PluginSidebarThread;
  onClose: () => void;
}) {
  const actions = useSidebarThreadActions();
  const [title, setTitle] = useState(thread.title ?? thread.displayTitle);
  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogContent className="max-w-sm">
        <DialogHeader>
          <DialogTitle>Rename thread</DialogTitle>
        </DialogHeader>
        <form
          className="flex gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (title.trim() === "") return;
            void actions.rename(thread.id, title.trim()).then(onClose);
          }}
        >
          <Input
            value={title}
            onChange={(event) => setTitle(event.target.value)}
            aria-label="Thread title"
            autoFocus
          />
          <Button type="submit" size="sm" disabled={title.trim() === ""}>
            Save
          </Button>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function SectionNameDialog({
  initial,
  title,
  onSave,
  onClose,
}: {
  initial: string;
  title: string;
  onSave: (name: string) => Promise<unknown>;
  onClose: () => void;
}) {
  const [name, setName] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogContent className="max-w-sm">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
        </DialogHeader>
        <form
          className="flex gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (name.trim() === "") return;
            onSave(name.trim()).then(onClose, (cause: unknown) => setError(errorText(cause)));
          }}
        >
          <Input value={name} onChange={(event) => setName(event.target.value)} aria-label="Section name" autoFocus />
          <Button type="submit" size="sm" disabled={name.trim() === ""}>
            Save
          </Button>
        </form>
        {error ? <p className="text-sm text-destructive">{error}</p> : null}
      </DialogContent>
    </Dialog>
  );
}

export function ConfirmDialog({
  title,
  body,
  confirmLabel,
  onConfirm,
  onClose,
}: {
  title: string;
  body: string;
  confirmLabel: string;
  onConfirm: () => Promise<unknown>;
  onClose: () => void;
}) {
  const [pending, setPending] = useState(false);
  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogContent className="max-w-sm">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{body}</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="ghost" size="sm" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="destructive"
            size="sm"
            disabled={pending}
            onClick={() => {
              setPending(true);
              onConfirm().finally(onClose);
            }}
          >
            {confirmLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function DueDialog({ threadId, onClose }: { threadId: string; onClose: () => void }) {
  const { rpc, state } = useFlowState();
  const current = state?.due[threadId];
  const [custom, setCustom] = useState("");
  const [reason, setReason] = useState(current?.reason ?? "");
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  const save = async (at: () => number | null) => {
    setPending(true);
    setError(null);
    try {
      const value = at();
      await rpc.call("due_set", { threadId, at: value, reason: value === null || reason.trim() === "" ? null : reason.trim() });
      onClose();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setPending(false);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogContent className="max-w-sm">
        <DialogHeader>
          <DialogTitle>Due date</DialogTitle>
          <DialogDescription>
            {current
              ? `${formatDue(current.at)}, ${formatWhen(current.at)}. ${current.source === "agent" ? "Set by the agent." : "Set by you."}`
              : "A thread rises to Now as its date gets close."}
          </DialogDescription>
        </DialogHeader>
        <div className="grid grid-cols-2 gap-2">
          {DUE_PRESETS.map((preset) => (
            <Button key={preset.when} variant="outline" size="sm" disabled={pending} onClick={() => void save(() => parseDue(preset.when))}>
              {preset.label}
            </Button>
          ))}
        </div>
        <form
          className="flex gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (custom.trim() !== "") void save(() => parseDue(custom));
          }}
        >
          <Input value={custom} onChange={(event) => setCustom(event.target.value)} placeholder="fri, 2026-10-12…" aria-label="Custom due date" />
          <Button type="submit" size="sm" disabled={pending || custom.trim() === ""}>
            Set
          </Button>
        </form>
        <Input value={reason} onChange={(event) => setReason(event.target.value)} placeholder="Optional: what falls due" aria-label="What falls due" />
        {error === null ? null : (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
        {current ? (
          <DialogFooter>
            <Button variant="ghost" size="sm" disabled={pending} onClick={() => void save(() => null)}>
              Clear date
            </Button>
          </DialogFooter>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

/** Focus is full: drop one to make room, or keep them all. */
export function FocusLimitDialog({
  limit,
  focusedIds,
  onReplace,
  onKeepAll,
  onClose,
}: {
  limit: number;
  focusedIds: readonly string[];
  onReplace: (threadId: string) => void;
  onKeepAll: () => void;
  onClose: () => void;
}) {
  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogContent className="max-w-sm">
        <DialogHeader>
          <DialogTitle>Focus is full</DialogTitle>
          <DialogDescription>
            You have {focusedIds.length} threads in Focus, and your limit is {limit}. Pick one to drop, or keep them all.
          </DialogDescription>
        </DialogHeader>
        <ul className="flex max-h-72 flex-col gap-1 overflow-y-auto">
          {focusedIds.map((threadId) => (
            <li key={threadId} className="flex items-center gap-2 text-sm">
              <span className="min-w-0 flex-1 truncate">
                <ThreadTitle threadId={threadId} />
              </span>
              <Button variant="ghost" size="sm" onClick={() => onReplace(threadId)}>
                Drop
              </Button>
            </li>
          ))}
        </ul>
        <DialogFooter>
          <Button variant="ghost" size="sm" onClick={onClose}>
            Cancel
          </Button>
          <Button size="sm" onClick={onKeepAll}>
            Keep all
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
