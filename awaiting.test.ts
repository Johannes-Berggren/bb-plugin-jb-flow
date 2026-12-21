import assert from "node:assert/strict";
import { test } from "node:test";
import { asksUser, classifyReply, handBack, promisesFollowUp, reportsCompletion, waitsOnOthers } from "./awaiting.ts";
import { parseStatusReport } from "./thread-status.ts";

test("hands-off messages count as your move", () => {
  assert.ok(asksUser("I've reopened the decision board. Use \"Copy this instead\" and paste the text here."));
  assert.ok(asksUser("Both are ready. Reply **go** for all, or **go 1,3**."));
  assert.ok(asksUser("Want me to open the PR?"));
  assert.ok(asksUser("Complete any password prompts. Tell me whether the second command succeeds."));
  assert.ok(asksUser("Please name the exact Slack channel for the alerts."));
  assert.ok(asksUser('Once Chris confirms, say "go" and I\'ll switch the setup.'));
  assert.ok(asksUser("Draft created in the Amesto thread. It remains unsent."));
  assert.ok(asksUser("Merging doesn't ship anything yet.\n\n1. Merge the three PRs now (recommended)\n2. Hold the merge\n3. You review first"));
  assert.ok(asksUser("Two things:\n> 1. **Check** the starts after login.\n> 2. **Clean up:** remove this worktree.\n\n*2026-10-04*"));
});

test("wrapped-up messages don't", () => {
  assert.ok(!asksUser("Merged #9995 into dev and closed T-10600. Everything in this thread is done."));
  assert.ok(!asksUser("All 16 checks passed and the PR is merged."));
  assert.ok(!asksUser("I'm waiting on the fresh review I requested, and will pick it up when it arrives."));
  assert.ok(!asksUser("**Blocked:** Waiting for release (last: v6.100.0)."));
  assert.ok(!asksUser("The open item is whether they need an AI block. If they say yes, that's new development."));
  assert.ok(!asksUser("The prod apply is running in the background. I'll report when it finishes."));
  assert.ok(!asksUser("Shipped in v0.2.15. If switching shows on v0.2.15 still misbehaves, tell me what you did and what went wrong."));
  assert.ok(!asksUser("Main's CI is blocked until #1113 merges.\n\nWhen #1113 is green, I'll:\n1. Merge it.\n2. Bring #1110 up to date and merge it.\n3. Run the first release train."));
  assert.ok(asksUser("If you place one on dev with a throwaway password, I'll check the admin side."));
});

test("optional offers alone do not hand the thread back to you", () => {
  assert.equal(handBack("All done. If you want anything else, the options are a refresh or another review."), "none");
  assert.equal(handBack("If you want, I can snooze this thread for 3 days."), "none");
  assert.equal(handBack("Let me know if you’d like another copy."), "none");
  assert.equal(handBack("If you prefer, I can add more detail. Please confirm the date."), "asks");
  assert.equal(handBack("If you approve the change, I can proceed."), "asks");
});

test("follow-up promises are detected, asks win", () => {
  assert.ok(promisesFollowUp("The prod apply is running in the background: 51,600 documents. I'll report when it finishes."));
  assert.ok(promisesFollowUp("Firebase is still issuing its certificate. I'm checking every 30 seconds for up to 30 minutes and will tell you when it's live."));
  assert.ok(promisesFollowUp("Still waiting on that CI result; will report when it lands."));
  assert.ok(!promisesFollowUp("I'll report when it finishes. Should I also merge #12?"));
  assert.ok(!promisesFollowUp("Merged and deployed. Nothing left to do."));
});

test("waiting on someone else", () => {
  assert.ok(waitsOnOthers("On #1136 and #1137, Alex is now the only pending reviewer. Their approvals are on older commits."));
  assert.ok(waitsOnOthers("The old order stays cancelled.\n\nOnce he sends the invoices, I can check that accounting numbered them."));
  assert.ok(waitsOnOthers("Everything planned for the pilot is done. The next step depends on Sam: which tenant users get access."));
  assert.ok(waitsOnOthers("CI passed. I'm waiting on the fresh review I requested, and will pick it up when it arrives."));
  assert.ok(waitsOnOthers("The two invoices now show as drafts in billing. Chris can push them to accounting from there."));
  assert.ok(waitsOnOthers("I've snoozed this thread until Thursday. When it wakes, I'll check the \"Re: documents\" thread for Sam's reply on two points."));
  assert.ok(waitsOnOthers("When the thread wakes on 12 Oct I'll check for a reply. If Jamie still hasn't answered, I'll draft a nudge for you to review."));
  assert.ok(waitsOnOthers("When the thread wakes, I'll check whether he replied and whether the invoice has been sent."));
  assert.ok(waitsOnOthers("When it wakes, I'll look for Taylor's reply in the thread."));
  assert.ok(waitsOnOthers("Sent the reminder to Morgan on Friday; still no reply from him."));
  assert.ok(!waitsOnOthers("Waiting for CI on #1191; I'll merge when it's green."));
  assert.ok(waitsOnOthers("Once Chris confirms, say \"go\" and I'll switch the setup."), "relaying his answer is waiting on him");
  assert.ok(waitsOnOthers("4. I apply the remaining eight pairs.\n\nTell me when he replies, or paste his answer here."));
  assert.ok(waitsOnOthers("> 1. Rebase the contract.\n> 2. Cancel 11506 if he agrees.\n>\n> Reply **go** with his answer and I'll do both."));
  assert.ok(!waitsOnOthers("Should I merge #12 now?"), "a real ask to you");
  assert.ok(!waitsOnOthers("Merged and deployed. Nothing left to do."));
  assert.ok(!waitsOnOthers("The job is scheduled. It will check the numbers every night."));
});

test("sign-offs, summaries and other people's steps aren't asks", () => {
  assert.ok(!asksUser("Done. PR #42 is merged and deployed. Let me know if you need anything else."));
  assert.ok(!asksUser("Fixed. Please note the migration takes ~3 minutes on prod."));
  assert.ok(!asksUser("Shipped in v1.4.2. I couldn't decide between two names so I kept the old one."));
  assert.ok(!asksUser("Summary of changes:\n\n1. Renamed the config loader\n2. Added tests for it\n3. Updated the README"));
  assert.ok(asksUser("Let me know which name you prefer."));
  assert.ok(waitsOnOthers("The PR is up. Sam needs to approve it before I can merge."));
  assert.ok(!waitsOnOthers("Pushed the fix. Waiting for the pipeline to go green."));
  assert.ok(!waitsOnOthers("Waiting for the tests to finish before merging."));
  assert.ok(promisesFollowUp("I’ll report back when the build finishes."));
});

test("'write go' is an ask", () => {
  assert.ok(asksUser("> **Recommended:** remove the endpoint.\n>\n> Write **go** and I'll make that change."));
});

const report = (fields: { next?: string; blocked?: string; after?: string; before?: string } = {}) =>
  [
    ...(fields.before ? [fields.before, ""] : []),
    "**Goal:** Fix the invoice export.",
    "**Done:** Merged the fix.",
    ...(fields.next ? [`**Next:** ${fields.next}`] : []),
    ...(fields.blocked ? [`**Blocked:** ${fields.blocked}`] : []),
    "",
    "### Stack",
    "`✅ [#12 Fix invoices](https://github.com/acme/web-app/pull/12) · merged`",
    ...(fields.after ? ["", fields.after] : []),
    "",
    "_2026-03-02 09:00 UTC_",
  ].join("\n");

const decision = [
  "### Next steps",
  "> [!TIP]",
  "> **Decision needed:** Which export format?",
  "> 1. CSV · simple (recommended)",
  "> 2. XLSX · richer",
  ">",
  "> Reply with the number.",
].join("\n");

const goList = [
  "### Next steps",
  "> [!TIP]",
  "> **Path forward:** Clean up, then close the ticket.",
  "> 1. Delete the branch · tidy",
  "> 2. Close the ticket · done",
  ">",
  "> Reply **go** for all, or **go 1,3**.",
].join("\n");

test("a report's Decision needed callout is your move", () => {
  assert.equal(handBack(report({ next: "Pick a format.", after: decision })), "asks");
  assert.ok(asksUser(report({ after: decision })));
  // Several picks: still your move, even without the Decision needed label.
  const several = decision.replace("**Decision needed:** ", "").replace("Reply with the number.", "Reply with one or more numbers, e.g. 1,2.");
  assert.equal(handBack(report({ next: "Clean up.", after: several })), "asks");
});

test("a report's go-list is ready, not your move", () => {
  const reply = report({ next: "Clean up.", after: goList });
  assert.equal(handBack(reply), "ready");
  assert.ok(!asksUser(reply));
  assert.ok(!waitsOnOthers(reply));
});

test("a report saying nothing is needed isn't your move", () => {
  assert.equal(handBack(report({ next: "No decision needed from you. Output accuracy remains unverified." })), "none");
  assert.equal(handBack(report({ next: "Nothing pending." })), "none");
  assert.equal(handBack(report({ next: "Nothing required from you." })), "none");
});

test("wording in a report's Stack or Progress isn't an ask", () => {
  const stack = "`👀 [#13 Please review the export](https://github.com/acme/web-app/pull/13) · can you see it?`";
  assert.equal(handBack(report({ next: "Nothing pending.", after: stack })), "none");
});

test("a report blocked on someone else waits on them", () => {
  const reply = report({ blocked: "Waiting on Alex's review." });
  assert.equal(handBack(reply), "waiting");
  assert.ok(waitsOnOthers(reply));
  assert.ok(!asksUser(reply));
  assert.equal(handBack(report({ blocked: "Waiting for release (last: v1.2.3, 2026-03-01)." })), "waiting");
});

test("a report blocked on you is your move", () => {
  assert.equal(handBack(report({ blocked: "Waiting for your PC to run the hardware checks." })), "asks");
  assert.equal(handBack(report({ blocked: "Needs you to approve the plan." })), "asks");
});

test("a Blocked line that says it isn't blocked doesn't count", () => {
  assert.equal(handBack(report({ blocked: "Nothing.", next: "Nothing pending." })), "none");
  assert.equal(handBack(report({ blocked: "None" })), "none");
});

test("blocked beats a go-list, but a decision beats blocked", () => {
  assert.equal(handBack(report({ blocked: "Waiting on Alex.", after: goList })), "waiting");
  assert.equal(handBack(report({ blocked: "Waiting on Alex.", after: decision })), "asks");
});

test("a question above the report is still your move", () => {
  assert.equal(handBack(report({ before: "Should I also migrate the old exports?", after: goList })), "asks");
});

test("a report's Next can ask you", () => {
  assert.equal(handBack(report({ next: "Your call on the rollout date." })), "asks");
});

test("replies without a report keep the keyword rules", () => {
  assert.equal(handBack("Both are ready. Reply **go** for all, or **go 1,3**."), "asks");
  assert.equal(handBack("Want me to open the PR?"), "asks");
  assert.equal(handBack("All 16 checks passed and the PR is merged."), "none");
  assert.equal(handBack("Alex is the only pending reviewer."), "waiting");
  assert.equal(handBack('Once Chris replies, tell me and I\'ll switch the setup.'), "waiting");
  assert.equal(handBack("No decision needed from you. Everything is merged."), "none");
});

test("work left to you stays your move, even with a go-list or a blocker", () => {
  const sendFirst = "> [!TIP]\n> **Path forward:** Turn on SSO.\n> 1. Turn it on · ready\n> 2. Test sign-in · confirm\n>\n> Reply **go** once you've sent it.";
  assert.equal(handBack(report({ next: "You send the draft; I turn on SSO after that.", blocked: "SSO waits on the test sign-ins.", after: sendFirst })), "asks");
  assert.equal(handBack(report({ next: "Run the dry run.", blocked: "It needs the production connector.", after: goList.replace("Reply **go** for all, or **go 1,3**.", "Reply **go** for step 1; step 2 is yours.") })), "asks");
});

test("nothing left for the agent doesn't mean nothing left for you", () => {
  assert.equal(handBack(report({ next: "Nothing is left on the cron move; two small follow-ups remain and they're your call." })), "asks");
  assert.equal(handBack(report({ next: "Nothing pending on my side; only the look at the archive view above remains." })), "asks");
  assert.equal(handBack(report({ next: "Nothing pending on my side." })), "none");
});

test("your call on an offered go-list is still ready", () => {
  assert.equal(handBack(report({ next: "Your call on the follow-up analysis below.", after: goList })), "ready");
});

test("the latest reply distinguishes blockers from ordinary questions", () => {
  const signIn = { hand: "asks", blocker: "signIn" };
  for (const blocked of [
    "Keys wait on Alex. Production needs you to sign in once.",
    "Waiting on you to log in to the console.",
    "Interactive login required.",
    "The SSO session has expired.",
    "Waiting for you logging in again.",
    "\n- Sam needs access.\n- The console needs you to complete a fresh staging login.",
  ]) assert.deepEqual(classifyReply(report({ blocked })), signIn, blocked);
  assert.deepEqual(classifyReply("Sign in to the console and retry."), signIn);
  assert.deepEqual(classifyReply("Go to Settings and sign in to continue."), signIn);
  assert.deepEqual(classifyReply(report({ blocked: "Waiting for your approval." })), { hand: "asks", blocker: "you" });
  assert.deepEqual(classifyReply(report({ blocked: "Waiting on Sam's test sign-ins." })), { hand: "waiting", blocker: "external" });
  assert.deepEqual(classifyReply(report({ after: decision })), { hand: "asks" });
});

test("a release wait is explicit even without a configured watcher", () => {
  const release = { hand: "waiting", blocker: "release" };
  assert.deepEqual(classifyReply(report({ blocked: "Waiting for production rollout." })), release);
  assert.deepEqual(classifyReply(report({ next: "Wait for the production release." })), release);
  assert.deepEqual(classifyReply("I'm waiting for the production deployment."), release);
  assert.equal(promisesFollowUp("I'm waiting for the production deployment."), false);
  assert.equal(classifyReply(report({ blocked: "Waiting for release.", after: decision })).hand, "asks");
  for (const text of [
    "No longer waiting for release. All done.",
    "The next release includes the sign-in fix.",
    "Updated the Sign in button. Checks passed.",
    "Sam needs to sign in first.",
    report({ blocked: "None.", next: "Nothing pending.", after: "### Progress\nSign in to preview   done" }),
  ]) assert.equal(classifyReply(text).blocker, undefined, text);
});

test("a required choice in Next is still an ask after the report says Done", () => {
  assert.equal(handBack("**Done:** Compared formats.\n\n**Next:** Choose CSV or JSON so I can continue."), "asks");
  assert.equal(handBack("**Done:** Compared formats.\n\n**Next:** I need your decision before I can continue."), "asks");
  assert.equal(handBack("**Done:** Compared formats.\n\n**Next:** Reply **go** for both."), "ready");
});

test("\"Archive.\" ends a thread like \"Nothing pending.\"; \"Snooze until\" hands nothing to you but isn't done", () => {
  assert.equal(handBack(report({ next: "Archive." })), "none");
  assert.equal(reportsCompletion(parseStatusReport(report({ next: "Archive." }), 0), report({ next: "Archive." })), true);
  assert.equal(reportsCompletion(parseStatusReport(report({ next: "Archive this thread." }), 0), report({ next: "Archive this thread." })), true);
  const snooze = report({ next: "Snooze until 2026-01-08: check the rollout numbers." });
  assert.equal(handBack(snooze), "none");
  assert.equal(reportsCompletion(parseStatusReport(snooze, 0), snooze), false);
  const mention = report({ next: "Archive the old builds once the release ships." });
  assert.equal(reportsCompletion(parseStatusReport(mention, 0), mention), false);
});

test("an outstanding request keeps an archive verdict from confirming completion", () => {
  for (const before of [
    "I’ll pause changes until you’ve tested the preview.",
    "The account requires verification. Jobs will resume after verification.",
  ]) {
    const reply = report({ before, next: "Archive." });
    assert.equal(handBack(reply), "asks");
    assert.equal(reportsCompletion(parseStatusReport(reply, 0), reply), false);
  }
});

test("descriptions of labels and requirements do not ask for decisions", () => {
  assert.equal(handBack(report({ before: "**Needs you** now shows approvals together.", next: "Nothing pending." })), "none");
  assert.equal(handBack(report({ before: "The spec lists the owner and decision needed before rollout.", next: "Product review of the plan." })), "none");
  for (const text of [
    "The agent **needs you** to choose a format.",
    "Decision needed before work can resume.",
    "One decision needed to unblock the test.",
    "A final decision needed from you.",
    "**Needs you** lists requests. Do you approve?",
  ]) assert.equal(handBack(text), "asks", text);
});

test("a report can assign the list to other people without hiding a real ask", () => {
  const before = "Proposed steps\n1. Check the sample.\n2. Review the export.";
  const next = "Alex and Sam select a file.";
  const waiting = { hand: "waiting", blocker: "external" };
  assert.deepEqual(classifyReply(report({ before, next })), waiting);
  assert.deepEqual(classifyReply(report({ next: "Sam will approve the change." })), waiting);
  assert.equal(handBack(report({ before, next: "You and Sam select a file." })), "asks");
  assert.equal(handBack(report({ before, next: "Sam and you select a file." })), "asks");
  assert.equal(handBack(report({ before: "Which one?\n1. CSV\n2. JSON", next })), "asks");
  assert.equal(handBack(report({ before: "Please confirm the date.", next })), "asks");
  assert.equal(handBack(report({ next, after: decision })), "asks");
  assert.equal(handBack(report({ next: next + " Can you check it?" })), "asks");
});

test("short optional step lists go to Ready, with explicit requests taking priority", () => {
  const offer = "### Next steps\n1. Write tests\n2. Update docs\n\n**Next:** Reply **go** for both.";
  const localized = "### Neste steg\n1. Skrive tester\n2. Oppdatere guiden\n\n**Neste:** Svar **go** for begge.";
  for (const steps of [offer, localized]) {
    assert.equal(handBack(steps), "ready");
    assert.equal(handBack("Please check the sample first.\n\n" + steps), "asks");
    assert.equal(handBack("Waiting for release.\n\n" + steps), "waiting");
  }
  assert.equal(handBack(offer.replace("Write tests", "You must send the report")), "asks");
  assert.equal(handBack(offer.replace("Write tests", "Please approve the change")), "asks");
  assert.equal(handBack(offer.replace("Write tests", "Which format?")), "asks");
  assert.equal(handBack("You can use the export directly.\n1. Open a file.\n2. Tap Download."), "none");
  assert.equal(handBack("You can use the export directly.\n1. Open a file.\n2. Tap Download.\nTell me if the file opens."), "asks");
  assert.equal(handBack("Two tasks for you\n1. Open a file.\n2. Tap Download."), "asks");
});

test("current verification and testing dependencies are asks, normal login behaviour is not", () => {
  const signIn = { hand: "asks", blocker: "signIn" };
  assert.deepEqual(classifyReply("Two accounts currently need verification. Open **Portal sign-in**."), signIn);
  assert.deepEqual(classifyReply("The account requires verification. Jobs will resume after verification."), signIn);
  assert.deepEqual(classifyReply("When you log in, I'll resume the import."), signIn);
  assert.equal(handBack("Files appear when you log in. The folder syncs automatically."), "none");
  assert.equal(handBack("Test accounts need verification in staging. Updated the docs."), "none");
  assert.equal(handBack("The account was verified. Open sign-in is a button."), "none");
  assert.equal(handBack("I will wait until you reply."), "asks");
  const next = "Try the preview. I’ll pause changes until you’ve tested it.";
  assert.equal(handBack(report({ next })), "asks");
  assert.equal(handBack(report({ next, after: goList })), "asks");
  assert.equal(handBack(report({ next: "I'll wait until the tests finish." })), "none");
});

test("reported retry and access waits stay distinct from active requests", () => {
  const next = "The rollout watcher will alert us if the job fails.";
  assert.deepEqual(classifyReply(report({ next })), { hand: "waiting", blocker: "release" });
  assert.equal(handBack(report({ next, before: "Should I retry it?" })), "asks");
  assert.equal(handBack(report({ next: next + " Can you review it?" })), "asks");
  assert.equal(handBack("The rollout watcher will alert us on every new version."), "none");
  const access = "The import remains unverified pending staging access.";
  assert.deepEqual(classifyReply(access), { hand: "waiting", blocker: "external" });
  assert.deepEqual(classifyReply(report({ next: access })), { hand: "waiting", blocker: "external" });
  assert.equal(handBack(access + " Can you enable it?"), "asks");
  assert.equal(handBack("I verified the list of pending access requests."), "none");
});
