// Autopilot: the routine PR steps the plugin takes itself, without an agent,
// for threads in a workspace with a conductor. Pure, so the rules are tested
// apart from gh and bb; conductor.ts carries them out.
//
// - CI green on a PR the worker said it would merge, when merging is its last
//   step: merge it (the repo's own method, never bypassing protection, only
//   the commit that went green). With more steps after the merge (in its words
//   or its Progress), wake the worker instead: it merges and carries on.
// - A merged PR that was the thread's last open one, which the worker meant
//   to merge: the work is done, so archive the thread.
// - Green the worker didn't ask about: note it; nobody needs waking.
// - What a worker must hear (the next PR in a stack, a closed PR, a watch
//   that ran out, a release shipped): forward it to the worker.
// - Anything else needs judgement: the conductor (an agent) gets it.
import type { AfterGreen } from "./conductor-routing.ts";

export type AutopilotAction = "merge" | "archive" | "record" | "forward" | "conductor";

export type AutopilotInput = {
  kind: string;
  afterGreen?: AfterGreen;
  /** The worker's own words say it merges once checks pass. */
  mergeIntent: boolean;
  /**
   * Its words or its Progress name more steps after the merge (deploy, rerun,
   * open the next PR, check tonight's run): it has to be woken anyway.
   */
  followUps: boolean;
  /** Its last status report says nothing is left, and its reply asks the user nothing. */
  nothingLeft: boolean;
  /** Its latest words wait for a review or approval: that outranks an earlier after_green. */
  hold?: boolean;
  /** The PR as last read (prs.ts), or null when it isn't tracked. */
  pr: { state: string; attention: string } | null;
  /** Open PRs on the thread besides this one. */
  otherOpenPrs: number;
};

export type AutopilotDecision = { action: AutopilotAction; reason: string };

const BLOCKED_ATTENTION: Record<string, string> = {
  changes_requested: "changes were requested",
  conflicts: "it has conflicts",
  checks_failed: "a check failed",
};

export function decide(input: AutopilotInput): AutopilotDecision {
  const wantsMerge = input.afterGreen === "merge" || (input.afterGreen === undefined && input.mergeIntent);
  switch (input.kind) {
    case "green":
    case "no-checks": {
      if (input.afterGreen === "nothing") return { action: "record", reason: "the worker needs nothing on green" };
      // The plan changed since the watch began ("I'll re-request her review"): the worker decides.
      if (input.hold) return { action: "forward", reason: "the worker is waiting for a review or approval" };
      if (!wantsMerge) {
        return input.kind === "green"
          ? { action: "record", reason: "green; the worker didn't say it merges" }
          : { action: "record", reason: "no checks; the worker didn't say it merges" };
      }
      // More steps follow the merge: the worker merges and carries on in one turn, so waking it is the saving.
      if (input.followUps) return { action: "forward", reason: "the worker has more to do after merging" };
      if (input.pr?.state === "draft") return { action: "conductor", reason: "the worker meant to merge, but the PR is a draft" };
      const blocked = input.pr ? BLOCKED_ATTENTION[input.pr.attention] : undefined;
      if (blocked) return { action: "conductor", reason: `the worker meant to merge, but ${blocked}` };
      return { action: "merge", reason: "green, and the worker said it merges" };
    }
    case "merged":
      if (input.otherOpenPrs > 0 || input.followUps) return { action: "forward", reason: "the worker has more to do" };
      // Only the worker's own "nothing pending" closes a thread: a merge alone isn't proof the work is done.
      if (input.nothingLeft) return { action: "archive", reason: "its last PR merged and its report says nothing is left" };
      return { action: "record", reason: "merged; left for you to close" };
    case "closed":
    case "timeout":
    case "unreadable":
    case "release":
      return { action: "forward", reason: "the worker has to act on it" };
    default:
      return { action: "conductor", reason: "needs judgement" };
  }
}

// "merge once CI is green", "I'll merge when checks pass", "auto-merge on green".
const MERGE_THEN = /\bmerg(?:e|es|ing)\b[^.\n]{0,60}\b(?:once|when|after|as soon as|on)\b[^.\n]{0,40}\b(?:green|ci|checks?|pass(?:es|ing)?|build)\b/i;
const THEN_MERGE = /\b(?:once|when|after|as soon as)\b[^.\n]{0,40}\b(?:green|ci|checks?|pass(?:es|ing)?)\b[^.\n]{0,40}\bmerg(?:e|es|ing)\b/i;
const AUTO_MERGE = /\bauto-?merg(?:e|es|ing)\b/i;
// "don't merge", "wait for review before merging", "ask before merging": the user decides.
const HOLD = /\b(?:don'?t|do not|won'?t|will not|not yet|never|before)\b[^.\n]{0,25}\bmerg(?:e|ing)\b|\bmerg(?:e|ing)\b[^.\n]{0,30}\b(?:your (?:ok|go|approval)|you (?:say|approve|confirm)|approval|review)\b/i;

// What comes after the merge in the same breath: "merge it, then deploy", "merge and close out the cycle".
const AFTER_MERGE = /\bmerg(?:e|es|ing)\b([^.\n]{0,200})/i;
const FOLLOW_UP = /\b(?:then|after that|afterwards|bring|deploy|release|rerun|re-run|open|start|close out|check|verify|monitor|report|approve|ship|publish|tag|backport|cherry-pick|retarget|rebase|update)\b/i;
// "once CI is green", "when checks pass": the condition, not a next step.
const CONDITION = /\b(?:once|when|after|as soon as)\b[^,]*?\b(?:green|ci|checks?|pass(?:es|ing)?)\b/gi;

/** Whether the worker's words name more steps after merging. */
export function followUpsAfterMerge(...texts: Array<string | null | undefined>): boolean {
  for (const text of texts) {
    const after = text ? AFTER_MERGE.exec(text)?.[1] : undefined;
    // "merge once green; nothing pending after that" ends the plan.
    if (after && !NOTHING_LEFT.test(after) && FOLLOW_UP.test(after.replace(CONDITION, ""))) return true;
  }
  return false;
}

// A Progress line for the merge itself: "CI + merge", "Merge #12", "PR merged".
const MERGE_MILESTONE = /\bmerg(?:e|es|ed|ing)\b/i;

/**
 * Whether the report's Progress has an unfinished step after a merge it hasn't
 * reached yet: "[██████░░░░] CI + merge" followed by "[░░░░░░░░░░] Tonight's
 * run green". The Next line often names only the merge, so this is where the
 * rest of the plan shows. Once the worker marks the merge done it already
 * knows, so nothing is inferred then.
 */
export function milestonesAfterMerge(milestones: ReadonlyArray<{ label: string; percent: number }> | null | undefined): boolean {
  if (!milestones) return false;
  let at = -1;
  milestones.forEach((milestone, index) => {
    if (MERGE_MILESTONE.test(milestone.label)) at = index;
  });
  return at >= 0 && milestones[at]!.percent < 100 && milestones.slice(at + 1).some((milestone) => milestone.percent < 100);
}

const NOTHING_LEFT = /\b(?:nothing (?:pending|left|else|more|to do)|no (?:next step|further steps?|follow-?ups?)|all done)\b|^\W*archive(?: (?:it|this(?: thread)?|the thread))?(?: now)?\W*$/i;

/** Whether a status report's Next says the work is finished. */
export function nothingLeft(next: string | null | undefined): boolean {
  return !!next && NOTHING_LEFT.test(next);
}

// "Anna hasn't reviewed it yet", "I'll re-request her review", "waiting on Sam's approval".
const WAITS_FOR_REVIEW =
  /\b(?:re-?request(?:ed|ing)?\s+(?:\w+\s+){0,2}review|(?:has|have)n?'?t?\s*(?:not\s+)?(?:yet\s+)?(?:been\s+)?reviewed|not\s+(?:yet\s+)?reviewed|awaiting\s+(?:\w+\s+){0,2}(?:review|approval)|waiting\s+(?:for|on)\s+(?:\w+(?:'s)?\s+){0,2}(?:review|approval)|needs?\s+(?:an?\s+)?(?:review|approval)\s+before|until\s+\w+\s+(?:approves|reviews|signs off))\b/i;

/** Whether the worker's latest words hold the merge for a review or approval. */
export function waitsForReview(...texts: Array<string | null | undefined>): boolean {
  const text = texts.filter(Boolean).join("\n");
  return !!text && (WAITS_FOR_REVIEW.test(text) || HOLD.test(text));
}

/** Whether the worker's own words say it merges once checks pass, and nothing says to hold. */
export function mergeIntent(...texts: Array<string | null | undefined>): boolean {
  const text = texts.filter(Boolean).join("\n");
  if (!text || HOLD.test(text)) return false;
  return MERGE_THEN.test(text) || THEN_MERGE.test(text) || AUTO_MERGE.test(text);
}
