import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";

import {
  type AuthEnvironmentScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  EnvironmentAuthorizationError,
} from "../auth.ts";
import { IsoDateTime, ThreadId, TrimmedNonEmptyString } from "../baseSchemas.ts";
import { ProviderApprovalPushHooks } from "../providerPolicy.ts";
import { FwaiPermissionId } from "./permissions.ts";

/**
 * The confirm card (the permissions design §7c): one tool call held by the server until the
 * environment's owner approves or denies it in one of their own clients. The text is the
 * server's, written from the tool, its permissions and its arguments, never the AI's summary.
 */

/** How long a card waits for its owner before it counts as denied. */
export const FWAI_CONFIRM_CARD_EXPIRY_MS = 60 * 60 * 1000;
/** The longest an ACP driver's call waits on a card before it is told to retry (§7c). */
export const FWAI_CONFIRM_CARD_SHORT_WAIT_MS = 45 * 1000;
/** The arguments a card shows, cut to this many characters. */
export const FWAI_CONFIRM_CARD_ARGUMENTS_MAX = 1_500;

export const FwaiConfirmCardId = TrimmedNonEmptyString.check(Schema.isMaxLength(64)).pipe(
  Schema.brand("FwaiConfirmCardId"),
);
export type FwaiConfirmCardId = typeof FwaiConfirmCardId.Type;

const RequesterPlace = {
  /** The bot asked, by its name in the group. */
  bot: Schema.String,
  /** The group's title, when it has one. */
  group: Schema.optional(Schema.String),
  /** The message that asked, cut short: what the request is for, in its asker's own words. */
  request: Schema.optional(Schema.String),
};

/**
 * Who asked for a group bot's request, as data so each client says it in its own language:
 * a person's message, one of their scheduled tasks, another AI, or (when the request cannot be
 * read) only the bot.
 */
export const FwaiConfirmCardRequester = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("user"), ...RequesterPlace, person: Schema.String }),
  Schema.Struct({
    kind: Schema.Literal("schedule"),
    ...RequesterPlace,
    person: Schema.String,
    scheduleName: Schema.String,
  }),
  Schema.Struct({
    kind: Schema.Literal("agent"),
    ...RequesterPlace,
    person: Schema.String,
    agentName: Schema.String,
  }),
  Schema.Struct({ kind: Schema.Literal("generic"), bot: Schema.optional(Schema.String) }),
]);
export type FwaiConfirmCardRequester = typeof FwaiConfirmCardRequester.Type;

/**
 * What approving the call lets it do, when the tool's permissions alone would not say it plainly;
 * each client says it in its own language. Absent: the permissions' descriptions say it.
 */
export const FwaiConfirmCardNeed = Schema.Union([
  /** The names of the owner's vault entries, never their values. */
  Schema.Struct({ kind: Schema.Literal("vault-list") }),
  /** One vault entry, by its name. */
  Schema.Struct({ kind: Schema.Literal("vault-use"), name: Schema.String }),
  /** A secret saved for this thread, typed into a page. */
  Schema.Struct({ kind: Schema.Literal("secret-input") }),
  /** Something past the calling thread: another thread, project, environment or repository. */
  Schema.Struct({
    kind: Schema.Literal("elsewhere"),
    target: Schema.Literals(["thread", "project", "environment", "repository"]),
  }),
]);
export type FwaiConfirmCardNeed = typeof FwaiConfirmCardNeed.Type;

export const FwaiConfirmCard = Schema.Struct({
  cardId: FwaiConfirmCardId,
  /** The thread whose run made the call: the card shows in its timeline. */
  threadId: ThreadId,
  runId: Schema.optional(Schema.String),
  /** A group bot's request: the card also shows in the group, to the bot's owner only. */
  deliveryId: Schema.optional(Schema.String),
  /** The tool's internal name, e.g. `t3_mcp_server_update`; clients show it without its prefix. */
  tool: Schema.String,
  /** What the call needs, from the permission table; clients show each one's description. */
  permissions: Schema.Array(FwaiPermissionId),
  /** ⚙: approving it changes what the environment runs from then on, in every thread. */
  lasting: Schema.Boolean,
  /** Its thread works for a colleague's request: the agent's window shows the card too. */
  agentWorkRequest: Schema.optional(Schema.Boolean),
  /** Who asked, for a group bot's request. */
  requester: Schema.optional(FwaiConfirmCardRequester),
  /** The question itself, when the call asks something its tool and arguments do not say. */
  question: Schema.optional(Schema.String),
  need: Schema.optional(FwaiConfirmCardNeed),
  /** The AI's own reason, shown apart and marked as unchecked. */
  note: Schema.optional(Schema.String),
  /**
   * The call's arguments as JSON, each top-level field cut so every one shows, within
   * `FWAI_CONFIRM_CARD_ARGUMENTS_MAX`; secret values are masked.
   */
  arguments: Schema.String,
  /** The fields `arguments` cut, with how many characters of each it left out. */
  truncated: Schema.optional(
    Schema.Array(Schema.Struct({ field: Schema.String, omitted: Schema.Number })),
  ),
  /** The whole card in the server's English, for clients without the structured view. */
  summary: Schema.String,
  /** Set when the card asks to run a repository's push hooks. */
  pushHooks: Schema.optional(ProviderApprovalPushHooks),
  createdAt: IsoDateTime,
  expiresAt: IsoDateTime,
});
export type FwaiConfirmCard = typeof FwaiConfirmCard.Type;

/** Every card waiting in the environment; sent whole now and on every change. */
export const FwaiConfirmCardsSnapshot = Schema.Struct({
  cards: Schema.Array(FwaiConfirmCard),
});
export type FwaiConfirmCardsSnapshot = typeof FwaiConfirmCardsSnapshot.Type;

/**
 * `approve_for_run`, on a group bot's card: this call and, until its request ends, every other
 * call of the same tool in that request, whatever its arguments. On any other card, `approve`.
 */
export const FwaiConfirmCardDecision = Schema.Literals(["approve", "approve_for_run", "deny"]);
export type FwaiConfirmCardDecision = typeof FwaiConfirmCardDecision.Type;

export const FwaiConfirmCardAnswerInput = Schema.Struct({
  cardId: FwaiConfirmCardId,
  decision: FwaiConfirmCardDecision,
});
export type FwaiConfirmCardAnswerInput = typeof FwaiConfirmCardAnswerInput.Type;

export class FwaiConfirmCardError extends Schema.TaggedError<FwaiConfirmCardError>()(
  "FwaiConfirmCardError",
  {
    reason: Schema.Literals(["not_found", "not_owner", "not_saved"]),
    message: Schema.String,
  },
) {}

export const FWAI_CONFIRM_CARD_WS_METHODS = {
  confirmCardsSubscribe: "fwai.confirmCards.subscribe",
  confirmCardsAnswer: "fwai.confirmCards.answer",
} as const;

const M = FWAI_CONFIRM_CARD_WS_METHODS;
const error = Schema.Union([FwaiConfirmCardError, EnvironmentAuthorizationError]);

const ConfirmCardsSubscribeRpc = Rpc.make(M.confirmCardsSubscribe, {
  payload: Schema.Struct({}),
  success: FwaiConfirmCardsSnapshot,
  error,
  stream: true,
});
const ConfirmCardsAnswerRpc = Rpc.make(M.confirmCardsAnswer, {
  payload: FwaiConfirmCardAnswerInput,
  error,
});

export const FWAI_CONFIRM_CARD_RPCS = [ConfirmCardsSubscribeRpc, ConfirmCardsAnswerRpc] as const;

/**
 * Owner sessions only: neither method is in `ThreadAccessPolicy`'s collaborator allowlist, and
 * no MCP tool answers a card (the permissions design §6a rule 9).
 */
export const FWAI_CONFIRM_CARD_RPC_SCOPES = {
  [M.confirmCardsSubscribe]: AuthOrchestrationReadScope,
  [M.confirmCardsAnswer]: AuthOrchestrationOperateScope,
} as const satisfies Record<(typeof M)[keyof typeof M], AuthEnvironmentScope>;
