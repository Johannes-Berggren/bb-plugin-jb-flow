import assert from "node:assert/strict";
import { test } from "node:test";
import { decide, followUpsAfterMerge, mergeIntent, milestonesAfterMerge, nothingLeft, waitsForReview, type AutopilotInput } from "./autopilot.ts";
import { parseStatusReport } from "./thread-status.ts";

const input = (fields: Partial<AutopilotInput>): AutopilotInput => ({
  kind: "green",
  mergeIntent: false,
  pr: { state: "open", attention: "ready_to_merge" },
  otherOpenPrs: 0,
  followUps: false,
  nothingLeft: false,
  ...fields,
});

test("a worker's own words count as merge intent", () => {
  assert.equal(mergeIntent("Next: merge once CI is green, then clean up."), true);
  assert.equal(mergeIntent("I'll merge when checks pass."), true);
  assert.equal(mergeIntent("Once CI is green I'm merging it."), true);
  assert.equal(mergeIntent("Turned on auto-merge."), true);
  assert.equal(mergeIntent(null, "Next: waiting for CI; merging after it passes"), true);
});

test("holding back, or no word on merging, is not intent", () => {
  assert.equal(mergeIntent("Don't merge until Sam has looked."), false);
  assert.equal(mergeIntent("Merge once green, but only after your approval."), false);
  assert.equal(mergeIntent("Wait for review before merging."), false);
  assert.equal(mergeIntent("CI is running. I'll report back."), false);
  assert.equal(mergeIntent(null, undefined), false);
});

test("green with merge intent merges; green without it is only noted", () => {
  assert.equal(decide(input({ afterGreen: "merge" })).action, "merge");
  assert.equal(decide(input({ mergeIntent: true })).action, "merge");
  assert.equal(decide(input({})).action, "record");
  assert.equal(decide(input({ afterGreen: "nothing", mergeIntent: true })).action, "record");
  assert.equal(decide(input({ kind: "no-checks", afterGreen: "merge" })).action, "merge");
});

test("an explicit after_green beats what the report says", () => {
  // "continue" is routed to the worker before autopilot; anything else stated is final.
  assert.equal(decide(input({ afterGreen: "nothing", mergeIntent: true })).action, "record");
});

test("a PR that can't merge goes to the conductor instead", () => {
  assert.equal(decide(input({ afterGreen: "merge", pr: { state: "open", attention: "conflicts" } })).action, "conductor");
  assert.equal(decide(input({ afterGreen: "merge", pr: { state: "open", attention: "changes_requested" } })).action, "conductor");
  assert.equal(decide(input({ afterGreen: "merge", pr: { state: "draft", attention: "draft" } })).action, "conductor");
});

test("only the worker's own 'nothing pending' archives a thread whose last PR merged", () => {
  assert.equal(decide(input({ kind: "merged", nothingLeft: true })).action, "archive");
  // Meaning to merge isn't proof the work is done (a release thread still had to check the deploy).
  assert.equal(decide(input({ kind: "merged", afterGreen: "merge" })).action, "record");
  assert.equal(decide(input({ kind: "merged", mergeIntent: true })).action, "record");
  assert.equal(decide(input({ kind: "merged", nothingLeft: true, otherOpenPrs: 1 })).action, "forward");
  assert.equal(decide(input({ kind: "merged", followUps: true })).action, "forward");
});

test("green with more steps after the merge wakes the worker instead of merging for it", () => {
  assert.equal(decide(input({ afterGreen: "merge", followUps: true })).action, "forward");
  assert.equal(decide(input({ mergeIntent: true, followUps: true })).action, "forward");
});

test("follow-up steps are read from the worker's own words", () => {
  // Real phrasings from a night of use: each had more to do after the merge.
  assert.equal(followUpsAfterMerge("Once its CI is green I'll merge it, bring it into the cycle branch, rerun the desktop lane and open the cycle's PR."), true);
  assert.equal(followUpsAfterMerge("Once `ci` is green on the reviewed head I'll merge it and close out the cycle."), true);
  assert.equal(followUpsAfterMerge("Once green I'll merge #2799, then start a staging deploy."), true);
  // ...and these had nothing after it.
  assert.equal(followUpsAfterMerge("The CI watcher is on the new commit, and I'll merge once it's green."), false);
  assert.equal(followUpsAfterMerge("#2801 merges itself once CI is green."), false);
  assert.equal(followUpsAfterMerge("Merge once CI is green; nothing pending after that."), false);
  assert.equal(followUpsAfterMerge(null, undefined), false);
});

test("a step after the merge in the report's Progress counts as a follow-up", () => {
  // A real report: Next named only the merge, Progress had tonight's run after it.
  const report = parseStatusReport(
    [
      "**Goal:** Fix the failures in last night's browser test run.",
      "",
      "**Done:** Fixed all three failures; PR open.",
      "",
      "**Next:** Merge #48 once CI is green.",
      "",
      "### Progress",
      "```",
      "[██████████] Diagnose 3 failures       done",
      "[██████████] Fix + every-PR checks     done",
      "[██████░░░░] CI + merge                running  ← here",
      "[░░░░░░░░░░] Tonight's run green",
      "```",
    ].join("\n"),
    0,
  );
  assert.equal(followUpsAfterMerge(report?.next), false);
  assert.equal(milestonesAfterMerge(report?.milestones), true);
  // So green wakes the worker to merge and carry on, and a merge someone else made is passed on.
  assert.equal(decide(input({ afterGreen: "merge", followUps: true })).action, "forward");
  assert.equal(decide(input({ kind: "merged", afterGreen: "merge", followUps: true })).action, "forward");
});

test("Progress only adds follow-ups while the merge is still ahead", () => {
  const steps = (...lines: Array<[string, number]>) => lines.map(([label, percent]) => ({ label, percent }));
  // The merge is the last step: autopilot merges as before.
  assert.equal(milestonesAfterMerge(steps(["Fix", 100], ["CI + merge", 60])), false);
  // Everything after the merge is already done.
  assert.equal(milestonesAfterMerge(steps(["CI + merge", 60], ["Docs", 100])), false);
  // The worker already reported the merge, so it knows: a later merged event wakes no one.
  assert.equal(milestonesAfterMerge(steps(["PR merged", 100], ["Tonight's run green", 0])), false);
  // The last merge in a stack decides.
  assert.equal(milestonesAfterMerge(steps(["Merge #1", 100], ["Merge #2", 40], ["Deploy to staging", 0])), true);
  // No merge line, no Progress: nothing is inferred.
  assert.equal(milestonesAfterMerge(steps(["Fix", 100], ["Verify", 0])), false);
  assert.equal(milestonesAfterMerge([]), false);
  assert.equal(milestonesAfterMerge(null), false);
});

test("a worker now waiting for a review gets green back, whatever it said when the watch began", () => {
  assert.equal(decide(input({ afterGreen: "merge", hold: true })).action, "forward");
  assert.equal(decide(input({ mergeIntent: true, hold: true })).action, "forward");
  // Real phrasing that let a merge through before this rule.
  assert.equal(waitsForReview("Anna has not reviewed them yet. Once CI is complete on each PR I'll re-request her review."), true);
  assert.equal(waitsForReview("Waiting on Sam's approval."), true);
  assert.equal(waitsForReview("Don't merge until the design review."), true);
  assert.equal(waitsForReview("I'll merge once CI is green."), false);
  assert.equal(waitsForReview("Reviewed and approved by Sam; merging once green."), false);
});

test("nothing left means the worker said so", () => {
  assert.equal(nothingLeft("Nothing pending."), true);
  assert.equal(nothingLeft("Nothing else; all done."), true);
  assert.equal(nothingLeft("Once a reviewer approves, check the prod deploy."), false);
  assert.equal(nothingLeft(null), false);
  assert.equal(nothingLeft("Archive."), true);
  assert.equal(nothingLeft("Archive this thread."), true);
  // A snoozed thread comes back; a mention of an archive is not a verdict.
  assert.equal(nothingLeft("Snooze until 2026-01-08: check the rollout numbers."), false);
  assert.equal(nothingLeft("Archive the old builds once the release ships."), false);
});

test("what the worker must act on is forwarded", () => {
  for (const kind of ["closed", "timeout", "unreadable", "release"]) assert.equal(decide(input({ kind })).action, "forward", kind);
});

test("anything else is the conductor's call", () => {
  assert.equal(decide(input({ kind: "needs-you" })).action, "conductor");
});
