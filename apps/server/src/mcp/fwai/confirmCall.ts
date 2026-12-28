// fwai: an MCP tool call asks its thread's owner through a confirm card (FwaiConfirmCards), never
// through the provider: the card is shown and answered in fwai's own clients for every driver.
import type {
  FwaiConfirmCardNeed,
  FwaiConfirmCardRequester,
  FwaiPermissionId,
  ProviderApprovalPushHooks,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ChatBotStore from "../../chatBot/ChatBotStore.ts";
import * as FwaiConfirmCards from "../../fwai/confirmCards/FwaiConfirmCards.ts";
import { PENDING_RETRY_TEXT } from "../../fwai/confirmCards/confirmCardText.ts";
import * as McpInvocationContext from "../McpInvocationContext.ts";
import type { Approval } from "../McpClientInput.ts";
import { groupRequester, ownerAnswerText } from "./groupChatConfirm.ts";
import { requiredPermissions } from "./permissions/toolPermissions.ts";

export interface ConfirmCallInput {
  readonly tool: string;
  readonly args: Readonly<Record<string, unknown>>;
  /** Defaults to what the permission table says the call needs. */
  readonly permissions?: ReadonlyArray<FwaiPermissionId> | undefined;
  readonly question?: string | undefined;
  readonly need?: FwaiConfirmCardNeed | undefined;
  readonly pushHooks?: ProviderApprovalPushHooks | undefined;
  readonly requester?: FwaiConfirmCardRequester | undefined;
  /** Keep an approval until `releaseConfirm`: see `ConfirmInput.hold`. */
  readonly hold?: boolean | undefined;
}

/** Set around a call an outer card approved: whether a card inside it ended with `pending_retry`. */
class InnerConfirmPending extends Context.Service<InnerConfirmPending, { pending: boolean }>()(
  "t3/mcp/fwai/confirmCall/InnerConfirmPending",
) {}

const cardsService = Effect.serviceOption(FwaiConfirmCards.FwaiConfirmCards).pipe(
  Effect.map(Option.getOrUndefined),
);

/** Whether this server asks by confirm card: then no client's own answer ever counts. */
export const confirmCardsApply = cardsService.pipe(Effect.map((cards) => cards !== undefined));

const confirmInput = Effect.fnUntraced(function* (input: ConfirmCallInput) {
  const scope = Option.getOrUndefined(
    yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext),
  );
  const thread = scope?.thread;
  if (thread === undefined) return undefined;
  const confirm: FwaiConfirmCards.ConfirmInput = {
    tool: input.tool,
    args: input.args,
    permissions: input.permissions ?? [...(requiredPermissions(input.tool, input.args) ?? [])],
    question: input.question,
    need: input.need,
    pushHooks: input.pushHooks,
    hold: input.hold,
    caller: {
      threadId: thread.threadId,
      providerInstanceId: thread.providerInstanceId,
      deliveryId: scope?.fwaiRun?.originBotDeliveryId,
      accountId: scope?.fwaiRun?.actingAccountId,
      requester: input.requester,
      agentWorkRequest: scope?.fwaiRun?.originAgentRequestId !== undefined,
    },
  };
  return confirm;
});

/**
 * The owner's answer for the calling thread's call; `undefined` when the call comes from no
 * thread (an external MCP client: no card can be shown for it) or the server runs without cards.
 */
export const confirmCall = Effect.fn("fwai.confirmCall")(function* (input: ConfirmCallInput) {
  const cards = yield* cardsService;
  const confirm = yield* confirmInput(input);
  if (cards === undefined || confirm === undefined) return undefined;
  const outcome = yield* cards.confirm(confirm);
  if (outcome === "pending_retry") {
    const outer = Option.getOrUndefined(yield* Effect.serviceOption(InnerConfirmPending));
    if (outer !== undefined) outer.pending = true;
  }
  return outcome;
});

/** Drops the approval a `hold` call kept. */
const releaseConfirm = Effect.fn("fwai.releaseConfirm")(function* (input: ConfirmCallInput) {
  const cards = yield* cardsService;
  const confirm = yield* confirmInput(input);
  if (cards !== undefined && confirm !== undefined) yield* cards.release(confirm);
});

/**
 * Runs `effect`, an approved `hold` call: its approval stays while a card inside it waits for a
 * retry, and goes once it ends any other way.
 */
export const withHeldApproval = <A, E, R>(
  input: ConfirmCallInput,
  effect: Effect.Effect<A, E, R>,
) =>
  Effect.suspend(() => {
    const inner = { pending: false };
    return effect.pipe(
      Effect.provideService(InnerConfirmPending, inner),
      Effect.ensuring(Effect.suspend(() => (inner.pending ? Effect.void : releaseConfirm(input)))),
    );
  });

/** Who a group run's call asks for, as the group chat gate says it; none for other calls. */
const groupRequesterOfCall = Effect.gen(function* () {
  const scope = Option.getOrUndefined(
    yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext),
  );
  const deliveryId = scope?.fwaiRun?.originBotDeliveryId;
  if (deliveryId === undefined) return undefined;
  const store = Option.getOrUndefined(yield* Effect.serviceOption(ChatBotStore.ChatBotStore));
  return groupRequester(store === undefined ? undefined : yield* store.get(deliveryId));
});

/**
 * What a call whose card waits tells its agent: a group run is also told to keep calling and not
 * to reply to the group or end the request meanwhile, as the group chat gate says it.
 */
export const pendingRetryTextOfCall = Effect.gen(function* () {
  const scope = Option.getOrUndefined(
    yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext),
  );
  return scope?.fwaiRun?.originBotDeliveryId === undefined
    ? PENDING_RETRY_TEXT
    : ownerAnswerText("pending_retry", "");
});

/** The tool behind each of upstream's `askApproval` keys. */
const ASKING_TOOL: Readonly<Record<string, string>> = { "push-hooks": "pull_request_create" };

/** Whether the tool may open a card of its own while it runs (`askApprovalByCard`). */
export const opensInnerCard = (tool: string) => Object.values(ASKING_TOOL).includes(tool);

/**
 * `McpClientInput.askApproval` where confirm cards apply: a card instead of an elicitation the
 * provider might answer by itself (dobig/fwai_code#693 item 5). `pending_retry` reads as `asked`;
 * the handler's answer then tells the agent to retry. A call from no thread cannot be shown a
 * card and is never taken on its client's word: it is `unavailable`. `undefined`: no cards here.
 */
export const askApprovalByCard = Effect.fnUntraced(function* (input: {
  readonly key: string;
  readonly state: string;
  readonly message: string;
  readonly pushHooks?: ProviderApprovalPushHooks;
}) {
  if (!(yield* confirmCardsApply)) return undefined;
  const outcome = yield* confirmCall({
    tool: ASKING_TOOL[input.key] ?? input.key,
    args: { state: input.state },
    permissions: [],
    question: input.message,
    pushHooks: input.pushHooks,
    requester: yield* groupRequesterOfCall,
  });
  const approval: Approval =
    outcome === undefined
      ? "unavailable"
      : outcome === "approved"
        ? "accepted"
        : outcome === "denied"
          ? "declined"
          : "asked";
  return approval;
});
