// Approve a plan and implement it on another model (the "Model choice on plan
// approval" setting). BB's plan card only approves on the model that wrote the
// plan, and a thread's model change normally waits for the next turn. An
// approved plan runs in the same turn, so the live session's model has to be
// switched by a steer, the only bb call that changes it mid-turn.
//
// The steer is sent before the approval. While the plan waits, bb can't take a
// prompt, so it queues the steer (waiting on the interaction) and sends it into
// the running turn itself the moment the approval is delivered. That lands the
// switch as early as bb allows, with no polling, and while the turn is still
// running, so it joins that turn instead of starting a new one. BB has no way
// to approve and switch in one step, so the first request after the approval
// may still go out on the planning model.
import type { BbPluginApi } from "@get-bb/plugin-sdk";

type Sdk = Pick<BbPluginApi["sdk"], "threads" | "system">;
type Interaction = Awaited<ReturnType<Sdk["threads"]["interactions"]["get"]>>;

export interface PlanModelOption {
  model: string;
  name: string;
}

export interface PlanModels {
  /** A plan on this thread is waiting for approval. */
  pending: boolean;
  /** The thread's selected model for the next request, when known. */
  current: string | null;
  /** The model of the last request the waiting turn accepted, if found. */
  approvalModel: string | null;
  /** Models offered by the thread's provider; empty when they can't be listed. */
  models: PlanModelOption[];
}

export function pendingPlan(interactions: readonly Interaction[]): Interaction | undefined {
  return interactions.find(
    (interaction) =>
      interaction.status === "pending" &&
      interaction.payload.kind === "approval" &&
      interaction.payload.subject.kind === "plan",
  );
}

export async function planModels(sdk: Sdk, threadId: string, includeApprovalModel = false): Promise<PlanModels> {
  const plan = pendingPlan(await sdk.threads.interactions.list({ threadId }));
  if (!plan) return { pending: false, current: null, approvalModel: null, models: [] };
  const [defaults, approvalModel] = await Promise.all([
    threadModels(sdk, threadId),
    includeApprovalModel && plan.turnId ? acceptedModel(sdk, threadId, plan.turnId).catch(() => null) : null,
  ]);
  return { pending: true, ...defaults, approvalModel };
}

async function acceptedModel(sdk: Sdk, threadId: string, turnId: string): Promise<string | null> {
  // Native approval resumes the waiting turn. The composer can already be
  // set to a different model for a later request.
  const [accepted, requests] = await Promise.all([
    sdk.threads.events.list({ threadId, types: ["turn/input/accepted"], order: "desc", limit: "20" }),
    sdk.threads.events.list({ threadId, types: ["client/turn/requested"], order: "desc", limit: "20" }),
  ]);
  const input = accepted.find((event) => event.type === "turn/input/accepted" &&
    event.scope.kind === "turn" && event.scope.turnId === turnId);
  if (input?.type !== "turn/input/accepted") return null;
  const request = requests.find((event) => event.type === "client/turn/requested" &&
    event.data.requestId === input.data.clientRequestId);
  return request?.type === "client/turn/requested" ? request.data.execution.model : null;
}

async function threadModels(sdk: Sdk, threadId: string): Promise<Pick<PlanModels, "current" | "models">> {
  const thread = await sdk.threads.get({ threadId });
  const [options, defaults] = await Promise.all([
    sdk.system
      // The environment when there is one, else the project: bb lists no
      // models when given both.
      .executionOptions(
        thread.environmentId
          ? { providerId: thread.providerId, environmentId: thread.environmentId }
          : { providerId: thread.providerId, projectId: thread.projectId },
      )
      .catch(() => null),
    sdk.threads.defaultExecutionOptions({ threadId }).catch(() => null),
  ]);
  const models =
    options && options.modelLoadError === null
      ? options.models.map((model) => ({ model: model.model, name: model.displayName || model.model }))
      : [];
  return { current: defaults?.model ?? null, models };
}

export async function approvePlan(sdk: Sdk, args: { threadId: string; model: string | null }): Promise<void> {
  const { threadId, model } = args;
  const plan = pendingPlan(await sdk.threads.interactions.list({ threadId }));
  if (!plan) throw new Error("No plan is waiting for approval on this thread.");
  const approve = () =>
    sdk.threads.interactions.resolve({
      threadId,
      interactionId: plan.id,
      resolution: { decision: "allow_once", grantedPermissions: null },
    });
  if (model === null) {
    await approve();
    return;
  }
  const name = (await threadModels(sdk, threadId)).models.find((option) => option.model === model)?.name ?? model;
  // Set first: bb checks the model against the provider's catalog, so a bad
  // choice fails before anything is sent or approved. It also keeps the model
  // for later turns, and the composer follows it.
  await sdk.threads.update({ threadId, model });
  // Steer while the plan still waits: bb queues it and delivers it into this
  // turn as soon as the approval goes through (see the header).
  const steer = await sdk.threads.send({
    threadId,
    mode: "steer-if-active",
    model,
    input: [
      { type: "text", text: `Switched to ${name} to implement the approved plan. Carry on.`, mentions: [] },
    ],
  });
  try {
    await approve();
  } catch (cause) {
    // Not approved: drop the held steer, or bb would send it once the plan is
    // settled some other way, possibly as a new turn.
    if (steer.delivery === "queued") {
      await sdk.threads.queuedMessages
        .delete({ threadId, queuedMessageId: steer.queuedMessage.id })
        .catch(() => undefined);
    }
    throw cause;
  }
}
