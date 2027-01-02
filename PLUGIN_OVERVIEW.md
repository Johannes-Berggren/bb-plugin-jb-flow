## Go through what waits on you

Open **Catch up** in the navigation. It deals one card per thread: first the threads waiting on you, read or not, then your unread updates. A card says why the thread is there, shows the agent's **Done** line and its question, and has the live conversation with its composer below.

Press `1`–`9` to answer with the option of that number, or `g` to run the steps an agent offers with *Reply go*. `→` marks an update read and `←` keeps it unread. An answer waits 8 seconds before it is sent, so **Undo** takes it back. A waiting thread you pass with **Later** returns the next morning, or sooner if it moves. On a phone the same actions are buttons under the thread.

The deck also opens with ⌥⇧C, and from the home page, the count on a workspace tab, the **Now** header in the sidebar and the Dashboard.

## Sidebar and Dashboard

**Now** in the Triage sidebar lists the same waiting threads. In a thread with a numbered question, **Your next move** shows the answers, and **Next in Now** takes you to the next thread waiting in the same workspace. Questions, testing requests and sign-ins stay in Now after you read them. Done requires confirmed completion across the thread tree.

Open **View** in the sidebar to group by **Projects**, **Sections** or **None**. Each workspace remembers the choice. With **Settings → Appearance → Thread list** on **Automatic**, installing JB Flow selects the Triage sidebar.

Open **Dashboard** for live workspace counts, the longest waits and recent activity. Select **Needs you** or **Stuck** to find the exact thread.

## Also included

- **Workspaces** group projects, threads and tools. The command palette searches threads, messages and pull requests within the selected workspace.
- **Focus and due dates** keep a time-sensitive thread in Now. The agent can call `set_thread_due` or use `snooze_thread` for a reminder.
- **PR and CI watches** let an agent call `wait_for_ci` and finish its turn. When checks finish or a review arrives, the thread gets an update.
- **Stream Deck integration** lets a separate companion controller follow the visible Catch up card and choose replies. It starts off.
- **Workspace MCP connections** lets you choose dedicated BB gateway connections per workspace. It starts off.

## Appearance

Choose **Graphite**, **Koi Palace** or **North Pole Express** in **Settings → Appearance → Palette**. For the illustrated scenes in Koi Palace and North Pole Express, turn on **Polish the entire BB interface** and choose **Glow** in **Settings → JB Flow**. Each of the eight open threads can have its own artwork, animation and matching tab color. Quiet keeps the palette without the illustrations. Choose **Carbon** under **Skin** for a dark editor look with compact rows, monospace labels and blue selections.

## Requirements and settings

Requires BB 0.52 or later with Plugin SDK 0.6.132 or later. Triage and replies work with your existing BB projects. GitHub features require a github.com repository and a signed-in GitHub CLI.

Open **Settings → JB Flow** to manage interface polish, workspace navigation, keyboard shortcuts and agent status reports. With polish on, use **Find a setting** to filter by topic or **Jump to** to open a section. The optional workspace conductor and auto-continue after a usage limit use agent quota when enabled. Both start off.

[Full documentation](https://github.com/Johannes-Berggren/bb-plugin-jb-flow)
