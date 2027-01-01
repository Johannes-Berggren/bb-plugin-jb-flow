## Work through the threads waiting on you

Open **Now** in the Triage sidebar to see which thread needs a decision. In a thread with a numbered question, **Your next move** shows the answers. Click one to send it. **Next in Now** takes you straight to the next thread waiting in the same workspace. Once there are no more, the composer says **You’re all caught up.**

Start in **All** to use this across projects. With **Settings → Appearance → Thread list** on **Automatic**, installing JB Flow selects the Triage sidebar. You can select a thread list there yourself.

## Dashboard and sidebar

Open **Dashboard** in navigation or the command palette for live workspace counts, the longest waits and recent activity. Select **Needs you** or **Stuck** to find the exact thread. Open it in split view. Running agents show the last three minutes of observed events. Pause the display without interrupting them.

Open **View** in the sidebar. Under **Group by**, choose **Projects** to see filed and unfiled threads together, **Sections** to separate Running, Waiting, Stuck and optional follow-ups, or **None** for a flat list. Under **Sort by**, choose **Last updated** or **Date created** for any grouping. Each workspace remembers both choices.

Questions, testing requests and sign-ins that hold up work stay in Now after you read them. Done requires confirmed completion across the thread tree. Use **Why it’s here** in a row’s menu to review or correct the latest reply.

## Other ways to catch up

- **Catch up** shows the threads waiting on you and your unread threads one at a time with their live conversation. Answer an agent's question with one key, reply, pass a waiting thread until the morning, keep an update unread or snooze it. Open it from the navigation, the count on a workspace tab, the **Now** header or the Dashboard.
- **Stream Deck integration** lets a separate companion controller follow the visible Catch up card, choose replies and open workspace tools. Turn it on in Settings → JB Flow. It starts off.
- **Workspace MCP connections** lets you choose dedicated BB gateway connections per workspace. It starts off. Shared connections and provider sign-ins keep their own settings.
- **Workspaces** group projects, threads and tools. The command palette searches threads, messages and pull requests within the selected workspace.
- **Focus and due dates** keep a time-sensitive thread in Now. The agent can call `set_thread_due` or use `snooze_thread` for a reminder.
- **PR and CI watches** let an agent call `wait_for_ci` and finish its turn. When checks finish or a review arrives, the thread gets an update.

## Appearance

Choose **Graphite**, **Koi Palace** or **North Pole Express** in **Settings → Appearance → Palette**. For the illustrated scenes in Koi Palace and North Pole Express, turn on **Polish the entire BB interface** and choose **Glow** in **Settings → JB Flow**. Each of the eight open threads can have its own artwork, animation and matching tab color. Quiet keeps the palette without the illustrations. Choose **Carbon** under **Skin** for a dark editor look with compact rows, monospace labels and blue selections.

## Requirements and settings

Requires BB 0.52 or later with Plugin SDK 0.6.132 or later. Triage and replies work with your existing BB projects. GitHub features require a github.com repository and a signed-in GitHub CLI.

Open **Settings → JB Flow** to manage interface polish, workspace navigation, keyboard shortcuts and agent status reports. With polish on, use **Find a setting** to filter by topic or **Jump to** to open a section. The optional workspace conductor and auto-continue after a usage limit use agent quota when enabled. Both start off.

[Full documentation](https://github.com/Johannes-Berggren/bb-plugin-jb-flow)
