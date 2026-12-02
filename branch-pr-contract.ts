import type { PluginRpcContract } from "@get-bb/plugin-sdk/app";
import { z } from "zod";

export const GITHUB_PR_STATUS = "bb--github-pr-status";

const branchPr = z.object({
  number: z.number(),
  title: z.string(),
  url: z.string(),
  state: z.enum(["draft", "open", "merged", "closed"]),
  attention: z.string(),
});
export type BranchPr = z.infer<typeof branchPr>;

// Shared by the app and server. BB's browser build does not shim the root SDK entry.
export const githubPrStatus = {
  pullRequests: {
    input: z.object({ keys: z.array(z.string()) }),
    output: z.record(z.string(), z.discriminatedUnion("outcome", [
      z.object({ outcome: z.literal("available"), pullRequest: branchPr }),
      z.object({ outcome: z.literal("absent") }),
      z.object({ outcome: z.literal("unavailable"), message: z.string() }),
    ])),
  },
} satisfies PluginRpcContract;
