// The bb surfaces JB Flow moved to with SDK 0.6.132: thread tabs, the Snooze
// header button, the status strip above the composer, and branch PRs read
// from bb's GitHub PR Status plugin.
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, waitFor } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { useComposer } from "@get-bb/plugin-sdk/app";
import { useBranchPr } from "./branch-pr";
import { PRS_TAB } from "./panel-tabs";
import { PullRequestsPanel, ReviewMergeAction, ThreadStatusStrip, threadPrs } from "./ui-extras";
import { HighCostModelBanner } from "./high-cost-model";

afterEach(() => cleanup());

const pr = {
  number: 12,
  title: "Fix export",
  url: "https://github.com/acme/web-app/pull/12",
  state: "open" as const,
  attention: "checks_failed",
};
const readyPr = { ...pr, attention: "ready_to_merge", repo: "acme/web-app", stackedOn: null } as const;
const idleThread = {
  id: "thr_a", status: "idle", archivedAt: null, environment: { id: "env_1" }, queuedWork: "none", hasPendingInteraction: false,
};

function BranchPr({ environmentId }: { environmentId: string | null }) {
  const branch = useBranchPr(environmentId);
  return <p>{branch ? `#${branch.number} ${branch.attention}` : "none"}</p>;
}

describe("bb SDK surfaces", () => {
  it("registers the side-panel tabs as thread action tabs", async () => {
    const app = await loadPluginApp(() => import("./app"));
    const ours = app.tabs.filter((tab) => ["prs", "dev-servers", "repo-commands"].includes(tab.id));
    expect(ours.map((tab) => [tab.id, tab.context.kind, tab.availability])).toEqual([
      ["prs", "thread", "action"],
      ["dev-servers", "thread", "action"],
      ["repo-commands", "thread", "action"],
    ]);
  });

  it("puts Snooze in the thread header, labelled with the snooze, and opens the dialog", async () => {
    const app = await loadPluginApp(() => import("./app"));
    const snooze = app.threadActions.find((action) => action.id === "snooze")!;
    expect(snooze.placement).toBe("header");
    const input = (data: unknown) => ({ thread: { id: "thr_a" }, data }) as never;
    expect(snooze.item(input({}))!.label).toBe("Snooze");
    expect(snooze.item(input({ thr_a: { until: Date.now() + 86_400_000 } }))!.label).toMatch(/^Snoozed until /);
    const opened: string[] = [];
    const listener = (event: Event) => opened.push((event as CustomEvent<string>).detail);
    window.addEventListener("jb-flow:snooze", listener);
    await snooze.item(input({}))!.run({} as never);
    window.removeEventListener("jb-flow:snooze", listener);
    expect(opened).toEqual(["thr_a"]);
  });

  it("shows the status strip in the context row above the composer", async () => {
    const app = await loadPluginApp(() => import("./app"));
    expect(app.threadContextSegments.map((segment) => segment.id)).toContain("status");
    expect(app.threadActions.some((action) => action.id === "status")).toBe(false);
  });

  it("updates the high-cost cue on model changes in its own compact composer", async () => {
    const component = () => {
      const composer = useComposer();
      return (
        <>
          <HighCostModelBanner />
          <button onClick={() => void composer.setSelection({ model: "acme-small" })}>Switch model</button>
        </>
      );
    };
    const settings = { highCostModels: "acme-large = Acme Large\r\nacme-pro" };
    const firstPane = renderSlot({ component }, {}, {
      settings,
      composer: { layout: "compact", selection: { model: "acme-large" } },
    });
    const secondPane = renderSlot({ component: HighCostModelBanner }, {}, {
      settings,
      composer: { selection: { model: "acme-pro" } },
    });
    expect(firstPane.container.textContent).toContain("High-cost model · Acme Large");
    expect(secondPane.container.textContent).toBe("High-cost model · acme-pro");
    fireEvent.click(firstPane.getByRole("button", { name: "Switch model" }));
    await waitFor(() => expect(firstPane.container.textContent).toBe("Switch model"));
    expect(secondPane.container.textContent).toBe("High-cost model · acme-pro");
  });

  it("hides the high-cost cue when the list is empty", () => {
    const slot = renderSlot({ component: HighCostModelBanner }, {}, {
      settings: { highCostModels: " \n " },
      composer: { selection: { model: "acme-large" } },
    });
    expect(slot.container.textContent).toBe("");
  });

  it("reads a branch's PR from GitHub PR Status, and shows none when it has none", async () => {
    const found = renderSlot({ component: () => <BranchPr environmentId="env_1" /> }, {}, {
      rpc: { pullRequests: () => ({ env_1: { outcome: "available", pullRequest: pr } }) } as never,
    });
    await waitFor(() => expect(found.container.textContent).toBe("#12 checks_failed"));
    cleanup();
    const absent = renderSlot({ component: () => <BranchPr environmentId="env_2" /> }, {}, {
      rpc: { pullRequests: () => ({ env_2: { outcome: "absent" } }) } as never,
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(absent.container.textContent).toBe("none");
    cleanup();
    const noEnvironment = renderSlot({ component: () => <BranchPr environmentId={null} /> }, {});
    expect(noEnvironment.container.textContent).toBe("none");
  });

  it("opens the Pull requests tab from the strip's PR chip", async () => {
    const state = { threadPrs: { thr_a: [{ ...pr, repo: "acme/web-app", stackedOn: null }] }, running: {}, watching: {} };
    const slot = renderSlot({ component: () => <ThreadStatusStrip threadId="thr_a" state={state as never} branchPr={null} /> }, {}, {
      experimental_panel: { openTab: () => true },
    });
    fireEvent.click(slot.getByRole("button", { name: "#12" }));
    expect(slot.experimental_panelCalls).toEqual([{ method: "openTab", options: { tab: PRS_TAB, title: "Pull requests" } }]);
  });

  it.each([true, false])("starts the branch PR review from the composer (compact: %s)", async (compact) => {
    const app = await loadPluginApp(() => import("./app"));
    const banner = app.composerCustomizations.find((item) => item.id === "thread-controls")!.banners![0]!;
    const slot = renderSlot(banner, {}, {
      settings: { reviewMerge: true, compactThreadControls: compact },
      composer: { scope: { kind: "thread", threadId: "thr_a" } },
      sidebarThreads: { threads: [idleThread] } as never,
      rpc: {
        state_get: () => ({ threadPrs: {}, running: {}, watching: {} }),
        decision_options: () => ({ mode: "choice", options: [] }),
        pullRequests: () => ({ env_1: { outcome: "available", pullRequest: readyPr } }),
        pr_review_merge: () => ({ queued: false }),
      } as never,
    });
    const button = await slot.findByRole("button", { name: "Review and merge acme/web-app#12" });
    expect(slot.rpcCalls.some((call) => call.method === "pr_review_merge")).toBe(false);
    fireEvent.click(button);
    await waitFor(() => expect(slot.rpcCalls.filter((call) => call.method === "pr_review_merge")).toEqual([
      { method: "pr_review_merge", input: { threadId: "thr_a", repo: "acme/web-app", number: 12 } },
    ]));
  });

  it("offers each ready PR separately in the panel and hides the controls when disabled or busy", () => {
    const branchPr = { ...readyPr, number: 13, url: "https://github.com/acme/api/pull/13" };
    const state = { threadPrs: { thr_a: [readyPr, { ...readyPr, number: 14, url: "https://github.com/acme/web-app/pull/14", attention: "checks_failed" }] } };
    const mount = (reviewMerge: boolean, status = "idle") => renderSlot({
      component: () => <PullRequestsPanel threadId="thr_a" state={state as never} branchPr={branchPr} />,
    }, {}, { settings: { reviewMerge }, sidebarThreads: { threads: [{ ...idleThread, status }] } as never });
    const enabled = mount(true);
    expect(enabled.getAllByRole("button", { name: /^Review and merge/ }).map((button) => button.getAttribute("aria-label"))).toEqual([
      "Review and merge acme/web-app#12", "Review and merge acme/api#13",
    ]);
    enabled.lifecycle.unmount();
    expect(mount(false).queryAllByRole("button", { name: /^Review and merge/ })).toHaveLength(0);
    expect(mount(true, "active").queryAllByRole("button", { name: /^Review and merge/ })).toHaveLength(0);
  });

  it.each([true, false])("keeps a merged PR out of review-and-merge actions (tracked merged: %s)", (trackedMerged) => {
    const tracked = { ...readyPr, stackedOn: 11, base: "feature-a", head: "feature-b", checkedAt: 123 };
    const merged = { ...tracked, state: "merged" as const, attention: "merged" as const };
    const created = [trackedMerged ? merged : tracked];
    const branch = { ...(trackedMerged ? readyPr : merged), url: "https://github.com/ACME/web-app/pull/12" };
    expect(threadPrs(created, branch)).toEqual([merged]);
    const slot = renderSlot({
      component: () => <PullRequestsPanel threadId="thr_a" state={{ threadPrs: { thr_a: created } } as never} branchPr={branch} />,
    }, {}, { settings: { reviewMerge: true }, sidebarThreads: { threads: [idleThread] } as never });
    expect(slot.getByText("merged")).toBeTruthy();
    expect(slot.queryAllByRole("button", { name: /^Review and merge/ })).toHaveLength(0);
  });

  it("opens the PR picker instead of starting a review when several PRs are ready", () => {
    const prs = [readyPr, { ...readyPr, number: 13, url: "https://github.com/acme/web-app/pull/13" }] as const;
    const slot = renderSlot({ component: () => <ReviewMergeAction threadId="thr_a" prs={prs} /> }, {}, {
      experimental_panel: { openTab: () => true },
    });
    fireEvent.click(slot.getByRole("button", { name: "Choose a pull request to review and merge" }));
    expect(slot.experimental_panelCalls).toEqual([{ method: "openTab", options: { tab: PRS_TAB, title: "Pull requests" } }]);
    expect(slot.rpcCalls).toEqual([]);
  });
});
