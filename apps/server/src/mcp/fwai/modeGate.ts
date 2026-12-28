// fwai: runs every MCP call through the run-mode matrix (permissions/modeDecision.ts, the permissions
// design §7d) once its principal's permission check passed: the owner's threads and their tasks,
// collaborators' runs, external MCP clients and group chat runs. 🟨 asks the owner by confirm card.
import { linkOriginIsFenced } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { McpSchema } from "effect/ai";

import * as LocalExecService from "../../fwai/localExec/LocalExecService.ts";
import type * as FwaiGatewayAuth from "../../fwaiGateway/FwaiGatewayAuth.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as McpInvocationContext from "../McpInvocationContext.ts";
import {
  type AgentWindow,
  type ApprovalSubjectServices,
  approvalCardQuestion,
  pendingApprovalExempt,
  windowRequestRefusal,
} from "./approveForOthers.ts";
import { issueQuestion } from "./permissions/approveForOthers.ts";
import { callerRunLimits } from "./callerRun.ts";
import { userWordAt } from "./windowUserWord.ts";
import { ModeCleared, WorkVaultGranted } from "./modeCleared.ts";
import {
  confirmCall,
  confirmCardsApply,
  opensInnerCard,
  pendingRetryTextOfCall,
  withHeldApproval,
} from "./confirmCall.ts";
import { modeRefusalText, CANNOT_ASK_TEXT, DENIED_TEXT } from "./permissions/modeDecision.ts";
import {
  type SelfProtection,
  selfCutoffText,
  selfProtection,
} from "./permissions/selfProtection.ts";
import type { ToolCondition } from "./permissions/toolPermissions.ts";
import {
  type CallerRunModes,
  matrixCall,
  matrixDecision,
  noThreadCardText,
  opensSecretPrompt,
  staticModeFacts,
} from "./permissions/modeGateDecision.ts";
import { agentMcpToolName } from "@t3tools/shared/fwaiMcpNames";

export interface ModeGateServices {
  readonly projections: Option.Option<ProjectionStore.ProjectionStoreV2["Service"]>;
  /** Whether the gateway is connected; without it `fwai_gateway` connect counts as not. */
  readonly gatewayAuth?: Option.Option<FwaiGatewayAuth.FwaiGatewayAuth["Service"]> | undefined;
  /** Where an approval card reads the item it approves from. */
  readonly approvalSubjects?: ApprovalSubjectServices | undefined;
  /** Whose tasks' requests its own later runs may approve. */
  readonly agentWindow?: AgentWindow | undefined;
}

/**
 * Set by tests that build only part of the server, without confirm cards: a call that would need
 * a card then runs on its declaration's own checks (`testkit/fwai/FwaiMcpToolkitSupport.ts`).
 * Production never sets it; there a missing card service refuses such a call.
 */
export class ModeGateWithoutCardsForTests extends Context.Reference<boolean>(
  "t3/mcp/fwai/modeGate/WithoutCardsForTests",
  { defaultValue: () => false },
) {}

const ACTIVE = ["preparing", "starting", "running", "waiting"] as const;

/** A thread's run with no other account, group chat, outside client or fencing link behind it. */
export const ownerOwnCaller = (scope: McpInvocationContext.McpInvocationScope) =>
  scope.thread !== undefined &&
  scope.client === undefined &&
  scope.fwaiRun?.actingAccountId === undefined &&
  scope.fwaiRun?.originBotDeliveryId === undefined &&
  scope.fwaiRun?.fencedLink !== true;

const isThreadNotFound = Schema.is(ProjectionStore.ProjectionStoreThreadNotFoundError);

/**
 * The caller's modes: what `/mcp` auth read for its run (`fwaiRun.modes`), else its thread's read
 * now, or what its client was approved for. `undefined` without projections or for a thread
 * that is gone; `unreadable` when the read failed.
 */
export const callerModes = Effect.fn("fwai.modeGate.callerModes")(function* (
  scope: McpInvocationContext.McpInvocationScope,
  services: Pick<ModeGateServices, "projections">,
) {
  if (scope.thread === undefined) {
    const client = scope.client;
    const limits = McpInvocationContext.clientModeCeiling(client);
    // A read-only client is the plan column: it may only read (the §7d "5 levels").
    return {
      runtimeMode: limits.runtimeMode,
      interactionMode: client?.access === "read-only" ? "plan" : limits.interactionMode,
      unattended: false,
    } satisfies CallerRunModes;
  }
  const read = scope.fwaiRun?.modes;
  if (read !== undefined) {
    return {
      ...read,
      unattended: scope.fwaiRun?.unattended === true,
      ownerOwnRun: ownerOwnCaller(scope),
    } satisfies CallerRunModes;
  }
  // A server built without projections (tests): the declarations' own checks decide.
  if (Option.isNone(services.projections)) return undefined;
  const records = yield* services.projections.value
    .getThreadRecords(scope.thread.threadId, ["runs"], {
      runStatuses: ACTIVE,
      includeLatestRun: true,
    })
    .pipe(
      Effect.catch((error) =>
        Effect.succeed(isThreadNotFound(error) ? ("gone" as const) : ("unreadable" as const)),
      ),
    );
  if (records === "unreadable") return records;
  // The declaration says the thread is gone.
  if (records === "gone" || records.thread.deletedAt !== null) return undefined;
  const byOrdinalDesc = records.runs.toSorted((left, right) => right.ordinal - left.ordinal);
  const calling =
    byOrdinalDesc.find((run) => (ACTIVE as ReadonlyArray<string>).includes(run.status)) ??
    byOrdinalDesc[0];
  return {
    ...callerRunLimits(scope, records.thread),
    unattended: scope.fwaiRun?.unattended === true || calling?.unattended === true,
    ownerOwnRun:
      ownerOwnCaller(scope) &&
      calling?.actingAccountId === undefined &&
      calling?.originBotDeliveryId === undefined &&
      records.thread.originBotDeliveryId === undefined &&
      (records.thread.linkOrigin === undefined || !linkOriginIsFenced(records.thread.linkOrigin)),
  } satisfies CallerRunModes;
});

/** `fwai_gateway` connect while the gateway is not connected approves its sign-in as the account. */
export const gatewayCallFacts = Effect.fn("fwai.modeGate.gatewayFacts")(function* (
  name: string,
  args: Readonly<Record<string, unknown>>,
  gatewayAuth: Option.Option<FwaiGatewayAuth.FwaiGatewayAuth["Service"]> | undefined,
) {
  const facts = new Set<ToolCondition>();
  if (name !== "fwai_gateway" || args.action !== "connect") return facts;
  const auth = gatewayAuth ?? Option.none();
  const state = Option.isNone(auth) ? Option.none() : yield* Stream.runHead(auth.value.state);
  if (Option.isNone(state) || state.value.status !== "connected") {
    facts.add("gateway.notConnected");
  }
  return facts;
});

/**
 * The handler-only facts the matrix needs that are cheap to find out for this call: the gateway's
 * (`gatewayCallFacts`), and a project's settings reset that falls back to the environment's.
 */
const modeCallFacts = Effect.fn("fwai.modeGate.callFacts")(function* (
  name: string,
  args: Readonly<Record<string, unknown>>,
  gatewayAuth: Option.Option<FwaiGatewayAuth.FwaiGatewayAuth["Service"]> | undefined,
  guarded: SelfProtection | undefined,
) {
  const facts = new Set(yield* gatewayCallFacts(name, args, gatewayAuth));
  for (const fact of staticModeFacts(name, args, guarded)) facts.add(fact);
  return facts;
});

const refusal = (text: string) =>
  new McpSchema.CallToolResult({ isError: true, content: [{ type: "text", text }] });

/**
 * A run that borrows a client it did not start the turn from: a delegated task, or a provider's
 * wake-up after the turn (§6a item 11). Its account and client calls all take a card.
 */
export const borrowsClient = (scope: McpInvocationContext.McpInvocationScope) =>
  scope.thread?.subagent === true || scope.fwaiRun?.inheritedOriginClient === true;

/** The facts self-protection compares the call with. */
const selfProtectionOf = Effect.fn("fwai.modeGate.selfProtection")(function* (
  name: string,
  args: Readonly<Record<string, unknown>>,
  scope: McpInvocationContext.McpInvocationScope,
) {
  const cloudEnvironment =
    name === "fwai_cloud_environment" &&
    (yield* LocalExecService.isCloudEnvironment.pipe(
      // Unknown counts as the cloud: stopping it then asks the owner first.
      Effect.orElseSucceed(() => true),
    ));
  return selfProtection(name, args, {
    providerInstanceId: scope.thread?.providerInstanceId,
    environmentId: scope.environmentId,
    cloudEnvironment,
  });
});

const readOnlyClient = (scope: McpInvocationContext.McpInvocationScope) =>
  scope.thread === undefined && scope.client?.access === "read-only";

/**
 * The matrix's answer for this call; `undefined` when it has none: a call the permission table
 * does not cover, or a caller whose modes cannot be read (its declaration refuses it, and a host
 * write or `run_on_local` is refused here).
 */
const decideMode = Effect.fn("fwai.modeGate.decide")(function* (
  name: string,
  args: Readonly<Record<string, unknown>>,
  scope: McpInvocationContext.McpInvocationScope,
  services: ModeGateServices,
  guarded: SelfProtection | undefined,
) {
  const subagent = borrowsClient(scope);
  const call = matrixCall(
    name,
    args,
    yield* modeCallFacts(name, args, services.gatewayAuth, guarded),
    {
      subagent,
      readOnlyClient: readOnlyClient(scope),
    },
  );
  if (call === undefined) return undefined;
  return matrixDecision(call, yield* callerModes(scope, services), {
    subagent,
    broadestRuntimeMode: scope.runtimeModeCeiling,
  });
});

const NOT_ASKED_TEXT =
  "Your user did not ask for this in the turn you are in, and they are not here to confirm it. Do not try again: tell them what waits and where they answer it. You may do it in a reply to their own message.";

/**
 * The agent's window answers for someone else by card only in a reply to its user: a card in a run
 * a report or a check-in started would hold the window with nobody there to answer it.
 */
const wakeApprovalRefusal = Effect.fn("fwai.modeGate.wakeApproval")(function* (
  scope: McpInvocationContext.McpInvocationScope,
  { agentWindow, projections }: ModeGateServices,
) {
  const caller = scope.thread?.threadId;
  if (caller === undefined || agentWindow === undefined || Option.isNone(agentWindow)) return;
  if (Option.isNone(projections) || !(yield* agentWindow.value.isAgentThread(caller))) return;
  const word = ownerOwnCaller(scope) ? yield* userWordAt(scope, projections.value) : null;
  return word === null ? NOT_ASKED_TEXT : undefined;
});

/**
 * Runs `handle` as the matrix says: unasked, after the owner approves a card, or never. A run
 * cleared here is marked `ModeCleared` for the declaration.
 */
export const modeGatedCall = Effect.fn("fwai.modeGate.call")(function* <A, E, R>(
  name: string,
  payload: unknown,
  scope: McpInvocationContext.McpInvocationScope | undefined,
  services: ModeGateServices,
  handle: (payload: unknown) => Effect.Effect<A, E, R>,
) {
  if (scope === undefined) return yield* handle(payload);
  const args =
    typeof payload === "object" && payload !== null && !Array.isArray(payload)
      ? (payload as Record<string, unknown>)
      : {};
  const guarded = yield* selfProtectionOf(name, args, scope);
  if (guarded?.kind === "refuse") {
    return refusal(selfCutoffText(agentMcpToolName(name), guarded.cutsOff));
  }
  const gated = yield* decideMode(name, args, scope, services, guarded);
  if (gated === undefined) return yield* handle(payload);
  if (gated === "unreadable") return refusal(CANNOT_ASK_TEXT);
  const { call, decision, modes } = gated;
  // The owner allowed this entry for the colleague's request the thread works for, in any mode.
  if (call.row === "secretUse" && modes.interactionMode !== "plan" && (yield* WorkVaultGranted)) {
    return yield* handle(payload).pipe(Effect.provideService(ModeCleared, { confirmed: true }));
  }
  const approving = call.row === "approveForOthers";
  const issuing = call.row === "issueIdentity";
  if (decision.kind === "refuse") {
    return refusal(
      modeRefusalText(name, decision.reason, {
        modes,
        row: call.row,
        readOnlyClient: readOnlyClient(scope),
        broadestRuntimeMode: scope.runtimeModeCeiling,
      }),
    );
  }
  const cleared = (confirmed: boolean) =>
    handle(payload).pipe(Effect.provideService(ModeCleared, { confirmed }));
  if (decision.kind === "allow" || opensSecretPrompt(name, args)) return yield* cleared(false);
  if (
    name === "t3_pending_request" &&
    approving &&
    (yield* pendingApprovalExempt(args, scope, modes, services.projections, services.agentWindow))
  ) {
    return yield* cleared(false);
  }
  const windowRefusal =
    name === "t3_pending_request"
      ? yield* windowRequestRefusal(args, scope, services.projections, services.agentWindow)
      : approving
        ? yield* wakeApprovalRefusal(scope, services)
        : undefined;
  if (windowRefusal !== undefined) return refusal(windowRefusal);
  const cardsApply = yield* confirmCardsApply;
  if (!cardsApply && (yield* ModeGateWithoutCardsForTests)) return yield* handle(payload);
  if (scope.thread === undefined) {
    return refusal(noThreadCardText(call.row));
  }
  if (!cardsApply) {
    yield* Effect.logError("A call needs a confirm card and this server has no card service", {
      tool: name,
    });
    return refusal(CANNOT_ASK_TEXT);
  }
  // Held only where a card inside the call may end it with a retry: the retry finds the owner's
  // approval still there and asks no second card.
  const hold = opensInnerCard(name);
  const question = approving
    ? yield* approvalCardQuestion(
        name,
        args,
        scope,
        services.projections,
        services.approvalSubjects,
      )
    : issuing
      ? issueQuestion(name, typeof args.action === "string" ? args.action : undefined)
      : undefined;
  const confirm = { tool: name, args, permissions: call.permissions, hold, question };
  const outcome = yield* confirmCall(confirm);
  if (outcome === "pending_retry") return refusal(yield* pendingRetryTextOfCall);
  if (outcome === undefined) return refusal(CANNOT_ASK_TEXT);
  if (outcome === "denied") return refusal(DENIED_TEXT);
  return yield* hold ? withHeldApproval(confirm, cleared(true)) : cleared(true);
});
