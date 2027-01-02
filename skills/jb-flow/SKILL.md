---
name: jb-flow
description: Catch up on the threads that wait on the user and the unread ones, one card at a time; organise BB projects, threads, sections and tools into workspaces; snooze BB threads until a date (with an optional wake-up prompt) and review the stale-thread digest with the `bb jb-flow` command or the snooze_thread tool.
---

# JB Flow

## Catch up

A UI feature, with no CLI, on while the **Catch up** setting is (the default). It goes
through one queue, one card at a time: every thread that waits on the user, read or
not (the threads in Now, subthreads included), then the unread ones. The **Catch up**
page in the navigation uses the full pane for the thread and composer. To open the
compact overlay, use ⌥⇧C (*Catch up*), ⌘K → *Catch up*, or the line above *Your move* on the home page. If the page is already open,
the shortcut focuses it. The deck also opens from the count on a workspace tab (which
switches to that workspace first), from **Catch up** on the sidebar's **Now** header
(shown on hover) and from **Catch up** beside **Needs attention** on the Dashboard.
New asks come first, then the ones already read and left
waiting, in Now's order, then updates. Each card says why the thread is there and what
happened since the user last read it, then shows the thread itself with its composer,
so they can read and answer in place. `→` marks read, `←` keeps it unread, `r` writes
in the thread, and `s`, `e`, `o` and `z` snooze, archive, open and undo. When the last
reply asks one question, the card shows its line and the numbered options are in the
thread below: `1`–`9` answers with that option and moves on, and `g` runs the steps offered with *Reply go* (a number runs
only that step). The answer is sent after 8 seconds, so undo takes it back. On a thread
that still waits on the user `→` is **Later**: the card stays out until the next
morning or until the thread moves, and the end screen offers **Go through the N still
waiting on you**. Only an answer, a snooze or an archive settles such a card. It is one
continuous queue: a thread that finishes while the user works (one they
just answered, for example) joins at the end on its own, and the end screen shows only
when nothing is left; it names the threads still working, which come back as cards. The deck
keeps its place across a reload for 15 minutes, and an answer the reload cut short
still goes out. The end screen also says how long the
deck took and the pace of the last 7 days, counted in the browser and sent nowhere.
On a phone the same actions are a row of buttons under the thread, and the card
keeps to a few lines so the conversation gets the screen.

When a user asks "what did I miss?", "what's waiting on me?" or wants to clear unread threads, point them here.
Hand-backs that end with a status report (Goal/Done/Next/Blocked plus Next steps) read
well in Catch up: the card shows the report's Done line and the question at the top, a
number key answers with that option, and the latest reply is at the bottom of the
card's thread.

## Settings

Open Settings → JB Flow. With interface polish on, use **Find a setting** or
**Jump to** to reach a category or setup panel. For illustrated themes, set
Skin to Glow and choose a palette in Settings → Appearance → Palette.
For a compact dark editor look, choose the Carbon skin. Turning off polish restores BB’s standard settings form.

## Stream Deck

A separate companion controller can use **Stream Deck integration** (off by default).
`bb jb-flow deck --controller [--wait <version>]` reports the active window and Catch up card.
Disabled controllers should release the device. When `control` is null, wait for a single
foreground BB window. Only on an explicit key press, use
`bb jb-flow deck --press <token> <action> [value]` with the displayed token and an advertised
action. Check BB after an unconfirmed press. Never replay it. Plain `bb jb-flow deck` stays read-only.

## Workspaces

Requires BB 0.52 or later with Plugin SDK 0.6.132 or later. The workspace navigation provider can be
selected under Settings → Appearance → Sidebar navigation. Workspaces group
projects, sections and tool navigation; they do not isolate credentials,
permissions or background plugin execution.

- `bb jb-flow workspaces`: JSON configuration and explicit thread assignments.
- `bb jb-flow workspaces assign <thread-id> <workspace-id|unassigned|auto>`.
- `bb jb-flow workspaces save '<json>'`: `{ id, name, projectIds, sectionIds, pluginIds, sectionOrder }`. Use `id: null` to create and an existing ID to edit. Selecting a project or section transfers its grouping to this workspace. Tools may be shared between workspaces; tools assigned nowhere appear everywhere.
- `bb jb-flow workspaces remove <workspace-id>`: remove grouping only, keeping threads, projects and sections; explicit assignments become unassigned.

Thread membership: explicit override, inherited parent, section, project, then
No workspace (id `unassigned`). All shows every workspace. A new install has no
workspaces until the user creates them (Create your first workspace in the bar). The active tab and last thread are local to
the browser session; configuration and assignments are server-persisted.

RPC equivalents are `workspaces_get(null)`, `workspace_save(workspace)`,
`workspace_remove({ id })`, and
`workspace_assign({ threadId, workspaceId, automatic })`. `automatic: true`
removes an override; `workspaceId: null, automatic: false` forces No workspace.

### Workspace MCP connections

Optional, off by default. Enable BB’s MCP connections experiment and both
**Workspaces** and **Workspace MCP connections** in JB Flow. Use Settings →
JB Flow → Workspaces → MCP to choose dedicated global connections with the
default switched off and no project overrides. Leave shared connections in BB.
Configure sign-in only through BB. Never put secrets or server URLs in a workspace.

`workspace_mcp({ retry: false })` lists connection names, slugs, IDs and
eligibility. With `retry: true` it also reconciles grants. A workspace save
accepts `mcpConnectionIds` (IDs, not slugs). Omit the field to preserve the
selection or pass `[]` to clear it. Only change access at the user’s request.
The thread’s resolved workspace controls its grants, including on manual moves
and before normal dispatch. Independent provider connections and manual thread
switches can still grant access. Turn the feature off with the gateway available
before disabling or removing the plugin to clear grants.

## Sidebar views

In the Triage sidebar, open **View** beside **Filters**. **Group by** offers
**Sections**, **Projects** and **None** (a flat list). **Sort by** offers
**Last updated** and **Date created** for any grouping, newest first.
**Use default sort** restores the global setting. Each workspace remembers both
choices and its folds. Changing either choice keeps filters applied.

**Dashboard** opens from navigation or the palette. Choose a workspace, filter
by **Needs you** or **Stuck** and open a thread in split view. Activity bars
count observed events over three minutes. A quiet run needs checking. It may
still be working. Pause freezes the display only.

In Sections, Running, Waiting, Stuck and Ready to go separate work in progress,
external dependencies, failures and optional next steps. Open holds unresolved
threads. Done needs a confirmed, read reply and a clear thread tree. Right-click
**Why it’s here** to review a classification or correct the current reply.
Corrections survive rule updates for that reply and clear on new work. When
work depends on the user testing a change or verifying an account, state that
dependency in **Next** or **Blocked** so the thread stays in Now.
Key `2` returns a filed thread to automatic sorting.

In Triage, ⌘-click, Shift-click or `x` on a row selects several threads. A bar
then archives, snoozes, moves, tags or marks them read together; `Esc` clears it.

## Now and Focus

A UI feature of the Triage list, on by default (**Now and Focus** in the plugin settings). The **Now** group at the top ranks what to do next: threads blocked on you, unanswered asks, threads marked as **Focus** that want something from you, and threads with a deadline coming up. Reading a thread doesn't clear it from Now. **Moving** holds Focus threads that don't need you right now. Press `f` on a row to add or remove Focus. A thread keeps its section while it's in Focus.

**Pin** keeps a thread accessible in Pinned at the top of the sidebar. **Focus** tracks whose turn it is in Now and Moving. The two marks can be used together.

Due dates: press `d` on a row, or run `bb jb-flow due <thread-id|--self> <when|none> [--reason <text>]`. Agents use the `set_thread_due` tool for real outside deadlines only. A date the user set can't be changed by an agent.

`bb jb-flow now [--json]` lists Now in order, and `bb jb-flow next` opens the next thread in it. Subthreads that need the user are in Now under their parent's row, and `next` opens the subthread itself. Tabs count what's waiting on the user in each workspace, subthreads included.

When a user asks how to keep track of what matters most, point them here.

## Palette (⌘K)

A UI feature, with no CLI. While the **⌘K opens the JB Flow palette** setting is on (it
is by default), BB's Search threads key opens JB Flow's palette. That key is ⌘K unless
it was rebound. In the palette:
- An empty query shows the sidebar's groups in its order (Now, Stuck, Running, the lanes, Done …), with chips for its filters. Groups folded in the sidebar are one row each that opens the group.
- Typing searches threads, messages, PRs, workspaces, projects and actions. What the sidebar says needs the user ranks first.
- `>` narrows to actions, `#` to PRs, `@` to workspaces, projects, lanes and sections, and `/` to files in the open thread's checkout.
- `is:needs`, `is:stalled`, `is:your-move`, `is:ready`, `is:pr-action`, `is:mergeable`, `is:autopilot`, `is:done`, `is:running`, `is:moving`, `is:snoozed`, `is:unread`, `is:pinned`, `is:pr`, `is:focus` and `is:due` filter threads; `in:<project>`, `ws:<workspace>`, `lane:<lane or section>`, `#<tag>` (or `tag:`) and `on:<machine>` filter by place, tag or machine.
- Tab on a project, workspace, lane or section lists all its threads, grouped like the sidebar.
- Tab on a thread lists its actions, including snooze, reply and move.
- On a selected thread row, ⌥E archives, ⌥S snoozes, ⌥F toggles Focus, ⌥U toggles read and ⌥1–5 moves it to a lane, and the palette stays open (Alt on Windows and Linux).

When a user asks how to search messages or act on threads quickly, point them here.
BB's own search stays in the quick palette under *Search threads…*.

## Model reminders

**Highlight high-cost models** in JB Flow settings accepts one model ID per line.
Use `bb provider models <providerId>` to find the IDs. Append `= Short label` to
customize the badge. Listed selections show an amber badge above the composer.
The plan review shows **Continues with …** beside **Approve plan** when the
waiting turn used a listed model and BB can identify it. Clear the list to turn
both cues off.

## Snooze

Snoozing moves a thread into the hidden "😴 Snoozed" section. Once a minute a
schedule checks for due snoozes. A due thread goes back to the section it came
from and is marked unread. If a note was given, the note is sent to the thread
as a prompt ("⏰ Snooze reminder: …").

- From inside a thread, prefer the `snooze_thread` agent tool: `{ when, note? }`.
- CLI:
  - `bb jb-flow snooze <thread-id|--self> <when> [--note <text>]`
  - `bb jb-flow unsnooze <thread-id|--self>`
  - `bb jb-flow snoozed [--json]`
  - `bb jb-flow wake-now`: runs the due check immediately

`<when>` accepts `30m`, `2h`, `3d`, `1w`, `today` (17:00), `tonight` (20:00),
`tomorrow` (08:00), `mon`…`sun` (next one, 08:00), `next-week`, `YYYY-MM-DD`
(08:00), and `YYYY-MM-DDTHH:MM`. All times are server-local.

Write the note as an instruction to the agent that will wake up, for example:
"Check whether Martin replied in Slack #billing; if so, summarize and propose
next steps."

If a snoozed thread is moved out of the Snoozed section by hand, or is
archived, its snooze is cancelled.

## Stale-thread digest

`bb jb-flow digest [--refresh] [--json]` lists threads that match all of these:

- unsectioned
- unpinned
- not running
- not snoozed
- idle longer than the `staleDays` setting (default 7)

The digest is rebuilt at 08:00 on weekdays and is shown on the BB homepage,
where the user can archive, keep for 14 days, or snooze threads. Never archive
digest threads unless the user asks you to.

## Repo commands (dev servers)

Each project can have repo commands. Running one opens a BB terminal tab in
the thread's side panel. If the command has a URL, a BB browser tab opens too,
as soon as the port accepts connections (the check gives up after 5 minutes).
A command can have several slots, and the first slot whose ports are all free
is used. For example `pnpm dev`, then `pnpm dev:2`, then `pnpm dev:3`, each on
its own ports, so parallel worktrees don't clash.

- `bb jb-flow repo [--self|<thread-id>]`: list pinned commands, root package.json scripts, and runs
- Scripts run as `script:<name>`, e.g. `bb jb-flow repo-run script:lint --self`
- `bb jb-flow repo-run <command-id> [--self|<thread-id>]`, e.g. `bb jb-flow repo-run dev --self`
- `bb jb-flow repo-stop <command-id> [--self|<thread-id>]`
- `bb jb-flow repo-config <project-name> '<json>'|reset`

When the user asks you to start the dev servers, run `repo --self` to see the
project's commands, then `repo-run <id> --self` (usually `dev`, or a
`script:<name>` such as `script:dev`). Don't start the dev server in your own
shell: that leaves the user without the terminal and browser tabs.

## Waiting on CI, reviews and releases (don't poll)

Never poll GitHub in loops. That means no `gh pr checks --watch`, no `gh run watch`, no `until gh …; sleep`, and no repeated `gh pr view`. Polling burns tokens and session limits.

- **CI and reviews:** after pushing or opening a PR, call the `wait_for_ci` tool and end your turn. The CLI equivalent is `bb jb-flow wait-ci --self [--pr <n>] [--for checks|reviews|both]`. You get a message when:
  - the checks finish (failed logs included),
  - a review or comment arrives, or
  - the PR merges or closes.

  The message only comes once your thread is idle. While you keep working, nothing arrives, so use `pr_status` to check a PR yourself.

  Say what you'll do once checks pass with `after_green` (CLI `--after-green`): `merge` when merging is part of your task, `continue` when more work follows (the next PR in a stack, a deploy step), `nothing` when green needs no action from you.

**Review & merge** in **Settings → JB Flow** (off by default) shows a button for ready PRs on idle threads. A click starts an agent review loop for the selected PR. The thread checks the head, addresses findings, and waits for required checks and reviews before merging the reviewed commit. In this loop use `after_green: "continue"` so the worker gets the CI result and can finish its review.
- **Releases:** when you're blocked on a release, say so plainly ("waiting for release") and end your turn.
  - In projects with `releaseWatch` configured, the thread is woken with "released: …" once a release PR merges and its workflows pass.
  - To register explicitly: `bb jb-flow release-wait --self`.
- **Usage limits:** if a session or weekly limit stops you, "continue" is scheduled automatically for just after the reset.

`bb jb-flow watches` lists everything currently being watched.

### When your workspace has a conductor

Some workspaces have a **conductor**: a permanent thread that takes routine PR news for every thread in it.

- In **More tools → Conductor → Conversation**, ask which threads are stuck, who owes the next move, or which are ready to archive. The review is read-only. The **Threads** tab shows the same groups, including visible subthreads. Archiving specific threads checks the latest work and managed workspaces before acting.
- You're still woken for CI failures and review feedback.
- CI green, merges and releases go to the conductor. Pass `after_green: "continue"` if you need to hear about green yourself.
- With `after_green: "merge"` the conductor merges for you; you may not hear about that PR again.
- A message starting `[conductor]` is the conductor relaying an instruction, often the user's own reply. Act on it in your thread as usual; don't message the conductor back.

## Threads with several PRs (stacked or across repos)

Every PR a thread opens with `gh pr create` is linked to it automatically, in any repo. Stacks are detected from base and head branches.

- `bb jb-flow prs --self [--json]`: the thread's PRs, in stack order, with each one's state (checks, review, conflicts, merged).
- `bb jb-flow pr-link <url> --self [--remove]`: link or unlink a PR that was opened another way, for example through a GitHub MCP tool or by someone else.
- `pr_status` (agent tool) returns the state of all of them in one call, from the plugin's cache, or live with `refresh: true`. Use it instead of `gh pr view` / `gh pr checks` for state; use `gh` only for full review comments or logs.
- `wait_for_ci` with no `pr` watches every open PR this thread created. Pass `repo` (owner/name) for a PR in another repo that this thread didn't create. News from all of a thread's PRs arrives as one message per check cycle.

## Decision buttons

When your message ends with a numbered list of options (one line each), the user can open **Your next move** above the composer for one-click replies, and an option marked "(recommended)" is highlighted. The reply is just the number.

When several options can go together, end the list with "Reply with one or more numbers, e.g. **1,3**." The user ticks options (the recommended ones start ticked) and presses Send. The reply is the picked numbers, comma-separated, like `1,3`. The user can also tick several on any other decision, so a reply like `1,3` can come back to a one-number question too.

When the list is steps for you to run and ends with "Reply **go** for all, or **go 1,3**", the user ticks steps and presses Go instead. The reply is `go` for all of them, or `go` followed by the picked numbers.
