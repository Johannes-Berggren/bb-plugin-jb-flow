import { defineRpcContract } from "@get-bb/plugin-sdk";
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

/** The part of GitHub PR Status's `pullRequests` contract Your Move reads. */
export const githubPrStatus = defineRpcContract({
  pullRequests: {
    input: z.object({ keys: z.array(z.string()) }),
    output: z.record(z.string(), z.discriminatedUnion("outcome", [
      z.object({ outcome: z.literal("available"), pullRequest: branchPr }),
      z.object({ outcome: z.literal("absent") }),
      z.object({ outcome: z.literal("unavailable"), message: z.string() }),
    ])),
  },
});
