// Classifies an idle thread's final agent message: did it end by handing the
// next move to the user (a question, options to pick, a decision board, "reply
// go"), or is the work wrapped up? Read-but-unanswered asks otherwise look
// like finished threads ("Done") even though the agent is waiting on you.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { endsWithGoOffer, parseDecisionOptions } from "./decisions.ts";
import { laneSections } from "./lanes.ts";
import { listLiveThreads } from "./thread-list.ts";
import type { Blocker } from "./needs-me.ts";
import { createHash } from "node:crypto";
import { mergeIntent } from "./autopilot.ts";
import { parseStatusReport, plain, type StatusReport } from "./thread-status.ts";

// Phrases that hand the next step to the user. Kept specific: status reports
// mention "decision" or "blocked" without waiting on anyone.
const ASKS = new RegExp(
  [
    String.raw`\?\s*$`,
    String.raw`(?:^|[.!?]\s+)(?:choose|select|confirm|approve|decide between)\b[^.!?\n]{0,160}\b(?:or|before I|so I can|to continue|which|whether)\b`,
    String.raw`\b(?:need (?:a|your) (?:choice|decision|approval)|waiting for your (?:reply|answer|choice))\b`,
    String.raw`\b(reply|answer|write|type|send)\s+["“*]{0,2}(go|yes)\b`,
    String.raw`\bsay\s+["“*]{1,2}(go|yes)\b`, // quoted: "if they say yes" is about someone else
    String.raw`\b(want me to|should i|shall i|would you like|do you want)\b`,
    String.raw`\bif you (place|send|run|give|share|paste|confirm|approve|sign)\b`,
    String.raw`\b(can|could|would) you\b`,
    // Sign-offs ("Let me know if you need anything else", "Please note…") aren't asks.
    String.raw`\blet me know\b(?!\s+if (you )?(need|have|want anything|there's anything|anything|something)|\s+if you'd like\b)`,
    String.raw`\btell me\b`,
    String.raw`\bplease\b(?!\s+(note|be aware|keep in mind|feel free|ignore))`,
    String.raw`\byour (call|decision|input|answer|go-ahead)\b`,
    String.raw`\bdecisions? (for you|board)\b|\bdecisions? needed (?:from|by) you\b`,
    String.raw`(?:^|[.!?:\n]|\b(?:one|a|final|another) )[*>\t ]*decisions? needed\b`,
    // Addressed to you only: "Sam needs to approve it" waits on Sam.
    String.raw`\byou (decide|choose|approve)\b|\bpick (one|an option|between|which|a|the)\b(?! up)`,
    String.raw`\bpaste (it|the text|them|his|her|their)\b`,
    String.raw`\b(waiting|blocked) (for|on|until) you\b`,
    String.raw`\bonce you('ve| have)?\b`,
    String.raw`\byou('ll)? need to\b`,
    String.raw`\bneeds? (you|your)\b`,
    String.raw`\b(you send it|unsent|in your drafts)\b`,
    String.raw`\bnext step:?\**\s*(send|sign|install|reply|review|approve|run)\b`,
  ].join("|"),
  "i",
);

const AWAITING_VERSION = 17;

/** Curly apostrophes as straight ones, so "I’ll" matches like "I'll". */
const straight = (text: string) => text.replace(/[’‘]/g, "'");

/** "No decision needed from you", "Nothing required from you": says the opposite of asking. */
const NOTHING_ASKED =
  /\b(?:no|not|without)\b[^.!?\n]{0,30}\b(?:decisions?|action|input|answer|reply|approval)\b[^.!?\n]{0,20}\b(?:needed|required|from you|for you)\b[^.!?\n]*[.!?]?|\bnothing\b[^.!?\n]{0,20}\b(?:needed|required)\b[^.!?\n]*[.!?]?/gi;

/** True when the tail of free text hands the next step to the user. */
function keywordAsks(text: string, requireChoice = false): boolean {
  text = straight(text);
  // Conditional fallbacks ("If it still breaks, tell me what you did") aren't
  // asks. Keep direct dependencies ("If you approve…") available to the matcher.
  const tail = text
    .trim()
    .slice(-900)
    .replace(NOTHING_ASKED, "")
    // A description of a UI label, e.g. "**Needs you** lists the requests".
    .replace(/\*\*needs you\*\*(?= (?:now )?(?:shows|groups|lists|contains|displays)\b)/gi, "")
    .replace(/(^|[.!?\n]\s*)if (?!you\b)(?:[^.!?\n]|[.!?](?=\S))*[.!?]?/gi, "$1");
  // A to-do list can be an ask too, unless the report assigns it to others.
  return ASKS.test(tail) || PAUSED_FOR_YOU.test(tail) || parseDecisionOptions(text, { strict: requireChoice }).length > 0;
}

/**
 * Who has the next move after a reply. "ready": the agent offers steps it can
 * do itself and only needs a go, so nothing is stuck on you.
 */
export type HandBack = "asks" | "ready" | "waiting" | "none";

const NOT_BLOCKED = /^(?:nothing|no\b|none\b|not blocked|n\/a|[-–—]$)/i;
const BLOCKED_ON_YOU = /\b(?:on|for|from) you\b|\byour\b|\bneeds? you\b|\byou (?:need|must|have to|decide|choose|approve)\b/i;
/** "You send the draft; I turn on…": the next step is addressed to you. */
const NEXT_IS_YOURS = /^you\b/i;
const PAUSED_FOR_YOU = /\b(?:i(?:'ll| will|'m)|we(?:'ll| will|'re)) (?:pause|wait|hold off|pausing|waiting|holding off)\b[^.!?\n]{0,90}\buntil you(?:'ve| have)?\b/i;
/** "Reply go once you've sent it", "step 2 is yours": a go-list that still has your own work in it. */
const YOUR_PART = /\breply \*{0,2}go\*{0,2} once you\b|\b(?:is|are) yours\b/i;
/** "Nothing pending on my side; only the check above remains": the agent is done, you aren't. */
const LEFT_TO_YOU = /\b(?:on my side|on my end|from me)\b[^.\n]*\b(?:remains?|left|yours?|you)\b/i;
/** The reply before a status report's first field: the agent's own words. */
const REPORT_START = /^\s*(?:[-*]\s+)?\*\*(?:Goal|Done|Next|Blocked):\*\*/im;

// Short reports sometimes only have a heading and a closing "go" prompt.
// Inspect the text above the offer separately so an earlier ask still wins.
function beforeOptionalSteps(text: string): string | null {
  const heading = /^#{2,4}[ \t]+(?:Next steps?|Neste steg)[ \t]*\r?$/im.exec(text);
  if (!heading) return null;
  const steps = text.slice(heading.index).trim();
  if (!endsWithGoOffer(steps)) return null;
  const body = straight(steps.slice(0, steps.lastIndexOf("\n")));
  if (ASKS.test(body) || PAUSED_FOR_YOU.test(body) || YOUR_PART.test(straight(steps)) || /\?|\byou must\b/i.test(body)) return null;
  return parseDecisionOptions(steps).length ? text.slice(0, heading.index) : null;
}

// Look for an action addressed to the reader, not a mention of a login screen,
// someone else's SSO test or a change that has already shipped.
const SIGN_IN_ACTION = String.raw`(?:sign (?:back )?in|log (?:back )?in|re-?authenticate)\b`;
const SIGN_IN = new RegExp(
  [
    String.raw`\b(?:needs? you to|(?:for|on) you to|you (?:need to|must|have to|should)|(?:once|after|until) you|please|could you|can you) (?:${SIGN_IN_ACTION}|complete (?:a |the )?[^.\n]{0,35}(?:login|sign-in)\b)`,
    String.raw`(?:^|[.!?]\s+|\bgo to [^.\n]{1,70} and )${SIGN_IN_ACTION}(?! (?:button|page|screen|link|flow)\b)`,
    String.raw`\b(?:waiting (?:for|on)|blocked (?:on|until)) you (?:signing|logging) (?:back )?in\b`,
    String.raw`\bopen (?:this|the) (?:new )?(?:sign-in|login) link\b`,
  ].join("|"),
  "i",
);
function signInRequired(text: string): boolean {
  if (SIGN_IN.test(text)) return true;
  // "When you log in" alone describes normal behaviour. Look for work on hold.
  if (/\bwhen you (?:(?:sign|log) (?:back )?in|re-?authenticate|complete (?:a |the )?[^.\n]{0,35}(?:login|sign-in))\b/i.test(text) &&
      /\b(?:will|'ll) (?:resume|continue|retry)\b/i.test(text)) return true;
  return /\baccounts? (?:currently )?(?:needs?|requires?) verification\b/i.test(text) &&
    /\b(?:open (?:[\w-]+ ){0,3}sign-in|resume (?:automatically )?after verification)\b/i.test(text);
}
// Noun phrases need the context of a Blocked field.
const LOGIN_BLOCK = new RegExp(
  [
    String.raw`\byour (?:[^.;]{0,30} )?(?:login|sign-in)\b`,
    String.raw`\b(?:login|sign-in|authentication|SSO session) (?:is |has )?(?:required|needed|expired)\b`,
    String.raw`\b(?:requires?|needs?|waiting for|awaiting) (?:an? )?(?:fresh |interactive |manual |SSO )*(?:login|sign-in|authentication)\b`,
  ].join("|"),
  "i",
);
const RELEASE = /\b(?:release|deploy(?:ment)?|rollout)\b/i;
// Watchers accept more hints (including a passing "next release"). Only
// classify an unstructured reply as blocked when it states a current wait.
const RELEASE_WAIT = /\b(?<!no longer |not |was )(?:wait(?:ing)? (?:for|on)|blocked (?:on|until|by)|awaiting) (?:the |a )?(?:next |new )?(?:prod(?:uction)? )?(?:release|deploy(?:ment)?|rollout)\b/i;
const RELEASE_ALERT = /^(?:the )?(?:release|deployment|rollout) watcher will (?:alert|notify|ping) (?:me|us)\b/i;
const ACCESS_WAIT = /\b(?:blocked|unverified|on hold) pending (?:[\w-]+ ){0,3}access\b/i;

type Classification = { hand: HandBack; blocker?: Blocker };

/** Read the latest reply only. The monitor can retain an older report after work resumes. */
export function classifyReply(text: string, includeRelays = false): Classification {
  const report = parseStatusReport(text, 0);
  if (!report) {
    const tail = straight(plain(text.slice(-1500)));
    if (signInRequired(tail)) return { hand: "asks", blocker: "signIn" };
    if (!includeRelays && relaysOthers(text)) return { hand: "waiting" };
    const before = beforeOptionalSteps(text);
    if (keywordAsks(before ?? text)) return { hand: "asks" };
    if (RELEASE_WAIT.test(tail)) return { hand: "waiting", blocker: "release" };
    if (ACCESS_WAIT.test(tail)) return { hand: "waiting", blocker: "external" };
    if (WAITS.test(straight(before ?? text).trim().slice(-700))) return { hand: "waiting" };
    return { hand: before !== null ? "ready" : "none" };
  }

  // Stack and Progress describe what happened, not who needs to act.
  const prose = text.slice(0, Math.max(0, text.search(REPORT_START)));
  const next = straight(report.next);
  const blocked = NOT_BLOCKED.test(report.blocked) ? "" : straight(report.blocked);
  if (signInRequired(blocked) || LOGIN_BLOCK.test(blocked) || signInRequired(next) || signInRequired(straight(plain(prose.slice(-1500))))) {
    return { hand: "asks", blocker: "signIn" };
  }
  if (BLOCKED_ON_YOU.test(blocked)) return { hand: "asks", blocker: "you" };
  const assigned = OTHER_OWNER.test(next);
  if (prose.trim() && keywordAsks(prose, assigned)) return { hand: "asks" };
  if (/\*\*Decision needed:?\*\*/i.test(text) || /\breply with (?:the|a|one(?: or more)?) numbers?\b/i.test(text)) return { hand: "asks" };
  if (NEXT_IS_YOURS.test(next) || PAUSED_FOR_YOU.test(next) || YOUR_PART.test(straight(text).slice(-900))) return { hand: "asks" };
  if (blocked) return { hand: "waiting", blocker: RELEASE.test(blocked) ? "release" : "external" };
  const release = RELEASE_WAIT.test(next) || RELEASE_ALERT.test(next);
  if (release || assigned || ACCESS_WAIT.test(next)) {
    if (keywordAsks(next)) return { hand: "asks" };
    return { hand: "waiting", blocker: release ? "release" : "external" };
  }
  if ((report.steps?.items.length ?? 0) > 0 || /\breply \*{0,2}go\b/i.test(text)) return { hand: "ready" };
  return { hand: LEFT_TO_YOU.test(next) || keywordAsks(next) ? "asks" : "none" };
}

export function handBack(text: string): HandBack {
  return classifyReply(text).hand;
}

export function asksUser(text: string): boolean {
  // Asking you to relay someone else’s answer is still a request.
  return classifyReply(text, true).hand === "asks";
}

// The agent said it would come back on its own ("I'll report when it finishes",
// "I'm checking every 30 seconds"). If the thread then stays idle, nothing is
// actually running and the promise is stalled: you have to nudge it.
const PROMISES = new RegExp(
  [
    String.raw`\bi('ll| will) (report|tell you|let you know|update you|check back|ping you|confirm|post)\b[^.\n]{0,60}\b(when|once|after|as soon as)\b`,
    String.raw`\bi('ll| will) (report|let you know|tell you) (back|the result)`,
    String.raw`\bi'm (checking|watching|polling|monitoring|waiting for)\b`,
    String.raw`\bi'm (still )?waiting on (that|the|it)\b`,
    String.raw`\b(is|are) (running|still running) in the background\b`,
    String.raw`\bwill report when\b`,
  ].join("|"),
  "i",
);

/** True when the message ends with the agent promising to follow up by itself. */
export function promisesFollowUp(text: string, { hand, blocker } = classifyReply(text)): boolean {
  return !blocker && hand !== "asks" && PROMISES.test(straight(text).trim().slice(-600));
}

// The next move is someone else's: a reviewer, a customer, a colleague. Names
// are capitalised words; "you" is excluded (that's an ask, handled above).
const PERSON = String.raw`(?:he|she|they|(?!(?:You|It|This|That|These|Those|We|There|Then|Once|When|CI|GitHub|Vercel|Linear|Sentry|Slack)\b)\p{Lu}[\p{L}'’-]+(?: \p{Lu}[\p{L}'’-]+)?)`;
const OTHER_OWNER = new RegExp(
  String.raw`^${PERSON} (?:and ${PERSON} (?:will |must |need to )?|will |must |needs to )(?:select|choose|confirm|review|approve|decide|sign|send)\b`,
  "u",
);
const WAITS = new RegExp(
  [
    String.raw`\b([Ww]aiting|[Ww]ait) (for|on) (?![Yy]ou\b|CI\b|ci\b|(the|that) CI\b|[Cc]hecks?\b|(the|that|it|a|its|all) (CI|build|deploy|release|certificate|run|job|result|pipeline|tests?|workflows?|suite|checks?|migration|merge|GitHub Actions)\b|release\b|deploy\b|pipeline\b|tests?\b|workflows?\b|GitHub Actions\b|[Aa]ctions\b)\w`,
    String.raw`\b([Oo]nce|[Ww]hen|[Uu]ntil|[Aa]fter) ${PERSON} (replies|responds|answers|confirms|approves|reviews|sends|signs|gets back|has (replied|answered|confirmed|reviewed))`,
    String.raw`\b(depends on|is up to|pending on|[Bb]locked on) ${PERSON}\b`,
    String.raw`\b(only )?pending reviewers?\b|\bawaiting (review|a reply|reply|response|approval|their|his|her)\b`,
    String.raw`\b(no|nothing|not) (reply|answer|response) (yet )?from\b`,
    String.raw`\b(check|look) (for|whether|if) (${PERSON}(’s|'s)? (reply|answer|response)|${PERSON} (replied|answered|responded|has (replied|answered)))`,
    String.raw`\b${PERSON} (still )?(hasn't|hasn’t|has not|haven't|haven’t) (answered|replied|responded|got back)`,
    String.raw`\bcheck (the [^.\n]{0,40} )?(thread|inbox|mail|email|channel) for (${PERSON}(’s|'s)?|a|any|their|his|her) (reply|answer|response)`,
    String.raw`\b${PERSON} (can|needs to|has to|should|will) (now )?(push|send|review|approve|sign|reply|confirm|answer|check|merge|decide)\b`,
    String.raw`\b([Aa]sked|[Ee]mailed|[Pp]inged|[Mm]essaged|[Nn]udged) ${PERSON}\b[^.\n]{0,60}\b(waiting|reply|answer|back)\b`,
  ].join("|"),
  "u",
);

// "Tell me when he replies", "Reply go with his answer": your only part is to
// pass someone else's answer on, so the thread is really waiting on them.
const RELAY = new RegExp(
  [
    String.raw`\b(tell me|let me know|paste (it|his|her|their)?|reply|say)\b[^.\n]{0,50}\b(when|once|after) ${PERSON} (replies|answers|responds|confirms|gets back|has replied)`,
    String.raw`\b([Oo]nce|[Ww]hen|[Aa]fter) ${PERSON} (replies|answers|responds|confirms|gets back)[^.\n]{0,40}\b(tell me|let me know|say|reply|paste)\b`,
    String.raw`\b(with|paste) (his|her|their) (answer|reply|response)\b`,
  ].join("|"),
  "u",
);

export function relaysOthers(text: string): boolean {
  return RELAY.test(straight(text).trim().slice(-600));
}

/** True when the message hands the next step to someone other than you. */
export function waitsOnOthers(text: string): boolean {
  return handBack(text) === "waiting";
}

/** A promise counts as stalled after the thread has been idle this long. */
export const STALLED_AFTER_MS = 60 * 60_000;

export function reportedBlocker(report: StatusReport | null): string | null {
  const blocked = report?.blocked.trim();
  return blocked && !/^(?:none|nothing|no|n\/?a|-)\.?$/i.test(blocked) ? blocked : null;
}

// "Archive." / "Archive this thread." is a finished thread's verdict, like "Nothing pending.". "Snooze until …" is not: the
// thread comes back, so it is never archived as done.
const COMPLETED = /^(?:nothing (?:pending|left|else|more|to do)|no (?:next steps?|further steps?|follow-?ups?)|all done|archive(?: (?:it|this(?: thread)?|the thread))?(?: now)?)(?: (?:on my side|after that))?[.!]?$/i;

export function reportsCompletion(report: StatusReport | null, reply: string, afterMerge = false): boolean {
  const next = report?.next ?? /^\s*(?:[-*]\s+)?\*{0,2}Next:\*{0,2}\s*(.+)$/im.exec(reply)?.[1];
  const [first, ...rest] = (next ?? "").trim().split(/\s*[;.]\s+(?=\S)/);
  const completed = COMPLETED.test(first ?? "") && rest.every((line) => COMPLETED.test(line)) ||
    afterMerge && rest.length === 1 && mergeIntent(first) && COMPLETED.test(rest[0]!);
  return completed && !reportedBlocker(report) && !report?.doingNow && !report?.steps?.items.length &&
    !asksUser(reply) && !/(?:\?\s*$|\bif you(?:['’]d)? (?:want|like|prefer)\b)/i.test(reply.slice(-900));
}

export type ReplyEvidence = {
  hash: string;
  at: number;
  complete: boolean;
  correction?: "reply" | "done";
};

export const replyKey = (text: string) => createHash("sha256").update(text.trim()).digest("hex");

export function createAwaiting(bb: BbPluginApi, changed: () => void) {
  const kv = bb.storage.kv;
  // Threads go idle together; one queue for all the maps so a write never
  // replaces another thread's result with a stale copy.
  let lock: Promise<unknown> = Promise.resolve();
  const read = async (key: string) => (await kv.get<Record<string, number>>(key)) ?? {};
  const blockers = async () => (await kv.get<Record<string, Blocker>>("blockers")) ?? {};
  const evidence = async () => (await kv.get<Record<string, ReplyEvidence>>("replies")) ?? {};
  const snapshot = async () => {
    await lock;
    const [awaiting, promised, waitingOthers, readyToGo, kinds, replies] = await Promise.all([
      read("awaiting"), read("promised"), read("waitingOthers"), read("readyToGo"), blockers(), evidence(),
    ]);
    return { awaiting, promised, waitingOthers, readyToGo, blockers: kinds, replies };
  };

  // A slow backfill read must not restore a blocker after a live event cleared it.
  let changedDuringBackfill: Set<string> | undefined;
  const classify = async (threadId: string, text: string, at = Date.now(), edit?: { hash: string; at: number; correction: ReplyEvidence["correction"] }) => {
    const { hand, blocker } = classifyReply(text);
    const correction = edit?.correction;
    const hash = replyKey(text);
    const complete = correction === "done" || (!correction && hand === "none" && reportsCompletion(parseStatusReport(text, at), text));
    const flags = {
      awaiting: correction ? correction === "reply" : hand === "asks",
      readyToGo: !correction && hand === "ready",
      promised: promisesFollowUp(text, { hand, blocker }),
      waitingOthers: hand === "waiting",
    };
    // Publish once per reply so a cleared ask and its replacement arrive together.
    const run = lock.then(async () => {
      const replies = await evidence();
      const previous = replies[threadId];
      // Replaying the very same reply on upgrade must preserve a user's choice.
      if (!edit && previous?.correction && previous.hash === hash && previous.at === at) return;
      if (edit && (previous?.hash !== edit.hash || previous.at !== edit.at || hash !== edit.hash)) {
        throw new Error("The reply changed. Check the latest update.");
      }
      if (correction === "done" && (blocker || flags.promised || flags.waitingOthers)) {
        throw new Error("There is still an outstanding blocker or follow-up.");
      }
      let dirty = false;
      if (text.trim() || previous) {
        if (text.trim()) replies[threadId] = { hash, at, complete, ...(correction && { correction }) };
        else delete replies[threadId];
        await kv.set("replies", replies);
        dirty = true;
      }
      for (const [key, value] of Object.entries(flags)) {
        const all = await read(key);
        if (value === (threadId in all)) continue;
        if (value) all[threadId] = at;
        else delete all[threadId];
        await kv.set(key, all);
        dirty = true;
      }
      const kinds = await blockers();
      if (kinds[threadId] !== blocker) {
        if (blocker) kinds[threadId] = blocker;
        else delete kinds[threadId];
        await kv.set("blockers", kinds);
        dirty = true;
      }
      if (dirty) changed();
    });
    lock = run.catch(() => undefined);
    await run;
    return hand;
  };

  bb.events.on("thread.idle", async ({ thread, lastAssistantText }) => {
    changedDuringBackfill?.add(thread.id);
    const text = lastAssistantText ?? "";
    const hand = await classify(thread.id, text, thread.latestAttentionAt ?? Date.now());
    // A thread you filed under "Waiting for others" returns to automatic sorting once a
    // turn ends without waiting on anyone (it asks you, or it's done).
    if (hand === "waiting") return;
    const current = await bb.sdk.threads.get({ threadId: thread.id }).catch(() => null);
    if (current?.sectionId == null) return;
    const { waiting } = await laneSections(bb);
    if (waiting && current.sectionId === waiting) await bb.sdk.threads.update({ threadId: thread.id, sectionId: null });
  });
  const clear = async ({ thread }: { thread: { id: string } }) => {
    changedDuringBackfill?.add(thread.id);
    await classify(thread.id, "");
  };
  bb.events.on("thread.active", clear);
  bb.events.on("thread.archived", clear);

  // Classify threads that went idle before the plugin was watching.
  bb.background.service("awaiting-backfill", {
    async start(signal) {
      // Bump when the rules change, so open threads are re-classified once.
      if ((await kv.get<number>("awaitingVersion")) !== AWAITING_VERSION) {
        changedDuringBackfill = new Set();
        try {
          const threads = await listLiveThreads(bb, { signal });
          for (const thread of threads) {
            if (signal.aborted) return;
            if (thread.status !== "idle" || changedDuringBackfill.has(thread.id)) continue;
            const output = await bb.sdk.threads.output({ threadId: thread.id, signal }).catch(() => null);
            if (signal.aborted) return;
            if (output?.output && !changedDuringBackfill.has(thread.id)) await classify(thread.id, output.output, thread.latestAttentionAt ?? thread.createdAt);
          }
          if (!signal.aborted) await kv.set("awaitingVersion", AWAITING_VERSION);
        } finally {
          changedDuringBackfill = undefined;
        }
      }
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
    },
  });

  /** Drops every thread that isn't live any more (archived ones are cleared on archive; this catches deletes). */
  async function prune(isLive: (threadId: string) => boolean) {
    for (const key of ["awaiting", "promised", "waitingOthers", "readyToGo", "blockers", "replies"]) {
      const run = lock.then(async () => {
        const all = (await kv.get<Record<string, number | Blocker>>(key)) ?? {};
        const gone = Object.keys(all).filter((threadId) => !isLive(threadId));
        if (gone.length === 0) return false;
        for (const threadId of gone) delete all[threadId];
        await kv.set(key, all);
        return true;
      });
      lock = run.catch(() => undefined);
      if (await run) changed();
    }
  }

  async function correct(threadId: string, hash: string, at: number, value: "reply" | "done" | null) {
    const { output } = await bb.sdk.threads.output({ threadId });
    const [thread] = await bb.sdk.threads.list({ threadIds: [threadId], limit: 1 });
    if (!thread || !output || thread.status !== "idle" || thread.hasPendingInteraction || thread.queuedWork !== "none" ||
        thread.archivedAt !== null || (thread.latestAttentionAt ?? thread.createdAt) > at) {
      throw new Error("Only the current idle reply can be corrected.");
    }
    changedDuringBackfill?.add(threadId);
    await classify(threadId, output, at, { hash, at, correction: value ?? undefined });
  }

  return { all: () => read("awaiting"), waitingOthers: () => read("waitingOthers"), snapshot, prune, correct };
}
