import {
  AGENT_REQUEST_TTL_MS,
  agentProposedAfterExecution,
  agentRequestOnlyAllowed,
  isAgentRequestOpen,
  type AgentEnvironmentRecord,
  type AgentProposal,
  type AgentProposedAction,
  type AgentRequest,
  type AgentRequestId,
  type EnvironmentId,
  type ThreadId,
} from "@t3tools/contracts";
import {
  AGENT_REPORT_KEY,
  AgentAskMessage,
  AgentCommandMessage,
  AgentEnvironmentMessage,
  AgentOutcomeMessage,
  AgentReportMessage,
  AgentRequestMessage,
  AgentStateMessage,
  RELAY_MESSAGES_MAX_BODY_BYTES,
  RelayMessageRefusal,
  relayMessageJsonBytes,
  type AgentAskBody,
  type AgentStateBody,
} from "@t3tools/contracts/fwai/relayApi";
import {
  agentRequestDeadline,
  agentStateOf,
  cancelRule,
  decideByRulesRule,
  decideRule,
  expireRule,
  forwardedOriginal,
  isoPlus,
  proposeRule,
  reportExecutionRule,
  returnAllowedRule,
  type AgentExecutionReport,
  type AgentRuleRefusal,
} from "@t3tools/shared/fwaiAgentRequestRules";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import * as Stream from "effect/Stream";

import type {
  RelayMessageInvalid,
  RelayMessageOutboxFull,
} from "../relayMessages/RelayMessageCore.ts";
import * as RelayMessageTypes from "../relayMessages/RelayMessageTypes.ts";
import { agentWorkKey } from "../../personalAgent/agentWorkKey.ts";
import {
  makeAgentRows,
  newRow,
  nextUpdatedAt,
  encodeAgent,
  type AgentRow,
  type AgentRows,
} from "./agentRows.ts";

// fwai: the personal agent on the message channel, this computer's side. Callbacks the channel
// runs only write rows and wake the work loop; sending, starting threads and running approved
// actions happen after their commit. An action runs only once the relay accepted the state that
// approves it, and only for the request generation and reset this computer holds.

/** Which way the account's requests go: decided by the relay's answer to `agent.report`. */
export type AgentPath = "unknown" | "channel" | "old";

export type AskConclusion =
  | { readonly _tag: "Accepted" }
  | { readonly _tag: "Refused"; readonly code: string };

/** Shared between the channel's callbacks and the service that acts on them. */
export class AgentChannelSignals extends Context.Service<
  AgentChannelSignals,
  {
    /** Something changed: the work loop runs. */
    readonly wake: Effect.Effect<void>;
    readonly wakes: Stream.Stream<void>;
    readonly path: Ref.Ref<{ readonly accountId: string | null; readonly path: AgentPath }>;
    readonly askWaiters: Map<string, Deferred.Deferred<AskConclusion>>;
  }
>()("t3/fwai/agentMessages/AgentChannelLocal/AgentChannelSignals") {
  static readonly layer = Layer.effect(
    AgentChannelSignals,
    Effect.gen(function* () {
      const events = yield* PubSub.sliding<void>(1);
      return AgentChannelSignals.of({
        wake: PubSub.publish(events, undefined).pipe(Effect.asVoid),
        wakes: Stream.fromPubSub(events),
        path: yield* Ref.make<{ readonly accountId: string | null; readonly path: AgentPath }>({
          accountId: null,
          path: "unknown",
        }),
        askWaiters: new Map(),
      });
    }),
  );
}

export class AgentChannelLocalError extends Schema.TaggedError<AgentChannelLocalError>()(
  "AgentChannelLocalError",
  { reason: Schema.String },
) {}

const isLocalError = Schema.is(AgentChannelLocalError);

const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const PRIOR_REQUESTS_LIMIT = 5;
const ASK_WAIT = Duration.seconds(10);
const TOO_LARGE = "That is too large to send to the relay. Make the text shorter, then try again.";

const refusalReason = (code: string) => {
  switch (code) {
    case "unknown_account":
      return "No colleague has that account.";
    case "not_authorized":
      return "That person is not in your organization.";
    case "no_agent":
      return "They have not turned on fwai Bot.";
    case "blocked":
      return "They are not taking requests from this person.";
    case "rate_limited":
      return "Too many requests just now.";
    case "conflict":
      return "Forward it to someone else.";
    case "closed":
      return "The request already ended.";
    default:
      return "The relay did not take it.";
  }
};

export interface AgentChannelLocalDeps {
  readonly sql: SqlClient.SqlClient;
  /** The account of the binding as it is now; null while unlinked. */
  readonly account: Effect.Effect<string | null>;
  readonly environmentId: Effect.Effect<string>;
  readonly signals: AgentChannelSignals["Service"];
  /** A new UUID, for the ids of forwards. */
  readonly uuid: Effect.Effect<string>;
}

type CallbackError = RelayMessageTypes.DesktopMessageCallbackError;

const callback = <A>(effect: Effect.Effect<A, CallbackError>) => effect;

/** The channel's callbacks: they write rows in the channel's own transaction, then wake the loop. */
export const agentDesktopHandlings = (
  deps: AgentChannelLocalDeps,
): ReadonlyArray<RelayMessageTypes.DesktopMessageHandling<unknown>> => {
  const rows = makeAgentRows(deps.sql);
  const now = DateTime.now.pipe(Effect.map(DateTime.toEpochMillis));

  const withAccount = Effect.fn("AgentChannelLocal.withAccount")(function* <A>(
    f: (accountId: string) => Effect.Effect<A, SqlError.SqlError>,
  ) {
    const accountId = yield* deps.account;
    if (accountId === null) return;
    yield* f(accountId);
    yield* deps.signals.wake;
  });

  /** Stops the request's work and deletes it once stopped: this computer no longer handles it. */
  const drop = (row: AgentRow, at: number): AgentRow => ({
    ...row,
    open: false,
    dirty: false,
    work: { ...row.work, stop: true, drop: true },
    updatedAt: at,
    closedAt: at,
  });

  const conclude = (waiter: string, conclusion: AskConclusion) =>
    Effect.suspend(() => {
      const deferred = deps.signals.askWaiters.get(waiter);
      return deferred === undefined ? Effect.void : Deferred.succeed(deferred, conclusion);
    }).pipe(Effect.asVoid);

  /** The relay has no channel for the agent: its copy is the record again. */
  const toOldPath = Effect.fn("AgentChannelLocal.toOldPath")(function* (accountId: string) {
    for (const row of yield* rows.list(accountId, "handling", "open")) {
      yield* rows.remove(row);
    }
    yield* rows.setValue(accountId, "path", "old");
    yield* rows.setValue(accountId, "reportedOnChannel", "0");
    yield* Ref.set(deps.signals.path, { accountId, path: "old" });
  });

  return [
    RelayMessageTypes.handling({
      definition: AgentAskMessage,
      onAccepted: (message) =>
        callback(
          withAccount((accountId) =>
            Effect.gen(function* () {
              const body = message.body as AgentAskBody;
              const at = yield* now;
              if (body.forwardedFrom !== undefined) {
                const row = yield* rows.get(accountId, "handling", body.forwardedFrom);
                if (row === null || row.request === null || row.forward?.id !== body.id) return;
                // The relay ended the original as it took the forward.
                yield* rows.put({
                  ...row,
                  request: forwardedOriginal(
                    row.request,
                    {
                      forwardedTo: body.id as AgentRequestId,
                      by: accountId,
                      toAccountId: body.toAccountId,
                      text: body.body,
                    },
                    nextUpdatedAt(row.request.updatedAt, at),
                  ),
                  open: false,
                  dirty: false,
                  forward: null,
                  lastCommandId: row.forward.commandId,
                  commandError: null,
                  work: { ...row.work, stop: true },
                  updatedAt: at,
                  closedAt: at,
                });
                return;
              }
              const row = yield* rows.get(accountId, "asked", body.id);
              if (row !== null && row.request !== null && row.request.progress === "queued") {
                yield* rows.put({
                  ...row,
                  request: { ...row.request, progress: "sent" },
                  updatedAt: at,
                });
              }
              yield* conclude(body.id, { _tag: "Accepted" });
            }),
          ),
        ),
      onRefused: (message, code) =>
        callback(
          withAccount((accountId) =>
            Effect.gen(function* () {
              const body = message.body as AgentAskBody;
              const at = yield* now;
              if (body.forwardedFrom !== undefined) {
                const row = yield* rows.get(accountId, "handling", body.forwardedFrom);
                if (row === null || row.forward?.id !== body.id) return;
                // Back to pending, with the reason for the owner.
                yield* rows.put({
                  ...row,
                  forward: null,
                  lastCommandId: row.forward.commandId,
                  commandError: `Could not forward: ${refusalReason(code)}`,
                  dirty: true,
                  updatedAt: at,
                });
                return;
              }
              const row = yield* rows.get(accountId, "asked", body.id);
              const waiting = deps.signals.askWaiters.has(body.id);
              if (row !== null) {
                yield* rows.put({
                  ...row,
                  open: false,
                  work: waiting ? row.work : { ...row.work, refused: code },
                  updatedAt: at,
                  closedAt: at,
                });
              }
              yield* conclude(body.id, { _tag: "Refused", code });
            }),
          ),
        ),
    }),
    RelayMessageTypes.handling({
      definition: AgentRequestMessage,
      // An idle computer on the channel would otherwise ignore what an older relay sends the old
      // way until its next report.
      onUnavailable: callback(
        Effect.gen(function* () {
          const accountId = yield* deps.account;
          if (accountId === null || (yield* rows.getValue(accountId, "path")) === "old") return;
          yield* withAccount(toOldPath);
        }),
      ),
      handle: (delivery) =>
        callback(
          withAccount((accountId) =>
            Effect.gen(function* () {
              const { request, generation, resetCount, fromOldPath } = delivery.body;
              const at = yield* now;
              const existing = yield* rows.get(accountId, "handling", request.id);
              // A repeat, or an older handover: what this computer holds is newer.
              if (existing !== null && existing.generation >= generation) return;
              const {
                progress: _progress,
                submitted: _submitted,
                commandError: _commandError,
                ...plain
              } = request;
              yield* rows.put({
                ...(existing ?? newRow({ accountId, role: "handling", requestId: request.id, at })),
                generation,
                resetCount,
                request: plain,
                open: isAgentRequestOpen(plain.status),
                // The relay marks it received from the first state.
                dirty: true,
                confirmed: false,
                registeredAt: null,
                oldPathApproval:
                  fromOldPath === true &&
                  plain.status === "accepted" &&
                  plain.execution?.state === "pending"
                    ? (plain.decision?.at ?? null)
                    : null,
                lastCommandId: null,
                commandError: null,
                forward: null,
                // Back after a move this computer may not have heard of: its earlier turns stop.
                work:
                  existing !== null && existing.resetCount < resetCount
                    ? { stop: true, stopFrom: existing.work.stopFrom ?? existing.resetCount }
                    : {},
                updatedAt: at,
                closedAt: null,
              });
            }),
          ),
        ),
    }),
    RelayMessageTypes.handling({
      definition: AgentCommandMessage,
      handle: (delivery) =>
        callback(
          withAccount((accountId) =>
            Effect.gen(function* () {
              const body = delivery.body;
              const at = yield* now;
              const row = yield* rows.get(accountId, "handling", delivery.key);
              if (row === null || row.request === null || row.generation !== body.generation) {
                return;
              }
              // A withdrawal that does not apply is not the owner's to hear of: the requester sees
              // the request's real state once the relay has the command concluded.
              const ownError = (message: string) =>
                body.command.kind === "cancel" ? null : message;
              if (!row.open || row.forward !== null) {
                yield* rows.put({
                  ...row,
                  lastCommandId: body.commandId,
                  commandError: ownError(
                    row.open
                      ? "A forward of this request is still on its way."
                      : "The request already ended.",
                  ),
                  dirty: row.open,
                  updatedAt: at,
                });
                return;
              }
              const updatedAt = nextUpdatedAt(row.request.updatedAt, at);
              const refuse = (refusal: AgentRuleRefusal) =>
                rows.put({
                  ...row,
                  lastCommandId: body.commandId,
                  commandError: ownError(refusal.message),
                  dirty: true,
                  updatedAt: at,
                });
              const command = body.command;
              if (command.kind === "cancel") {
                const result = cancelRule(row.request, updatedAt);
                if (!result.ok) return yield* refuse(result.refusal);
                yield* rows.put(closedRow(row, result.value, body.commandId, at));
                return;
              }
              const result = decideRule(row.request, command.decision, body.by, updatedAt);
              if (!result.ok) return yield* refuse(result.refusal);
              if (result.value.kind === "forward") {
                const forwardId = `areq_${yield* deps.uuid}`;
                yield* rows.put({
                  ...row,
                  forward: {
                    id: forwardId,
                    toAccountId: result.value.toAccountId,
                    text: result.value.text,
                    commandId: body.commandId,
                    sent: false,
                  },
                  updatedAt: at,
                });
                return;
              }
              const next = result.value.request;
              if (!isAgentRequestOpen(next.status)) {
                yield* rows.put(closedRow(row, next, body.commandId, at));
                return;
              }
              yield* rows.put({
                ...row,
                request: next,
                lastCommandId: body.commandId,
                commandError: null,
                dirty: true,
                confirmed: false,
                registeredAt: null,
                updatedAt: at,
              });
            }),
          ),
        ),
      onFailed: (delivery, reason) =>
        callback(
          withAccount((accountId) =>
            Effect.gen(function* () {
              const body = delivery.body;
              const commandId =
                typeof body === "object" &&
                body !== null &&
                "commandId" in body &&
                typeof body.commandId === "string"
                  ? body.commandId
                  : null;
              const cancel =
                typeof body === "object" &&
                body !== null &&
                "command" in body &&
                typeof body.command === "object" &&
                body.command !== null &&
                "kind" in body.command &&
                body.command.kind === "cancel";
              const row = yield* rows.get(accountId, "handling", delivery.key);
              if (row === null || commandId === null || !row.open) return;
              yield* rows.put({
                ...row,
                lastCommandId: commandId,
                commandError: cancel
                  ? null
                  : reason === RelayMessageRefusal.expired
                    ? "The decision reached this computer too late."
                    : "This computer could not carry out the decision.",
                dirty: true,
                updatedAt: yield* now,
              });
            }),
          ),
        ),
    }),
    RelayMessageTypes.handling({
      definition: AgentStateMessage,
      onAccepted: (message) =>
        callback(
          withAccount((accountId) =>
            Effect.gen(function* () {
              const body = message.body as AgentStateBody;
              const row = yield* rows.get(accountId, "handling", message.key);
              if (row === null || row.request === null || row.generation !== body.generation) {
                return;
              }
              const confirmed = row.request.updatedAt === body.state.updatedAt;
              // By content, not message id: a newer state may have replaced the one that held it.
              const registers =
                body.state.status === "accepted" &&
                body.state.execution?.state === "pending" &&
                body.state.decision?.at !== undefined &&
                body.state.decision.at === row.request.decision?.at;
              if (!confirmed && !registers) return;
              yield* rows.put({
                ...row,
                confirmed: row.confirmed || confirmed,
                registeredAt: registers ? body.state.decision!.at : row.registeredAt,
              });
            }),
          ),
        ),
      onRefused: (message, code) =>
        callback(
          withAccount((accountId) =>
            Effect.gen(function* () {
              if (code !== RelayMessageRefusal.denied && code !== "closed") return;
              const body = message.body as AgentStateBody;
              const row = yield* rows.get(accountId, "handling", message.key);
              // Only a refusal of the generation held here: an older one says nothing about it.
              if (row === null || row.generation !== body.generation) return;
              yield* rows.put(drop(row, yield* now));
            }),
          ),
        ),
    }),
    RelayMessageTypes.handling({
      definition: AgentOutcomeMessage,
      handle: (delivery) =>
        callback(
          withAccount((accountId) =>
            Effect.gen(function* () {
              const { request } = delivery.body;
              const at = yield* now;
              const existing = yield* rows.get(accountId, "asked", request.id);
              const open = isAgentRequestOpen(request.status);
              const already =
                existing?.request?.status === request.status && existing.open === open;
              yield* rows.put({
                ...(existing ?? newRow({ accountId, role: "asked", requestId: request.id, at })),
                request,
                open,
                work:
                  !open && !already ? { ...existing?.work, wake: true } : (existing?.work ?? {}),
                updatedAt: at,
                closedAt: open ? null : at,
              });
            }),
          ),
        ),
    }),
    RelayMessageTypes.handling({
      definition: AgentReportMessage,
      onAccepted: () =>
        callback(
          withAccount((accountId) =>
            Effect.gen(function* () {
              yield* rows.setValue(accountId, "path", "channel");
              yield* rows.setValue(accountId, "reportedOnChannel", "1");
              yield* Ref.set(deps.signals.path, { accountId, path: "channel" });
            }),
          ),
        ),
      onRefused: (_message, code) =>
        callback(
          withAccount((accountId) =>
            Effect.gen(function* () {
              if (code !== RelayMessageRefusal.unsupported) return;
              yield* toOldPath(accountId);
            }),
          ),
        ),
    }),
    RelayMessageTypes.handling({
      definition: AgentEnvironmentMessage,
      handle: (delivery) =>
        callback(
          withAccount((accountId) =>
            Effect.gen(function* () {
              const { agent, asked, released } = delivery.body;
              const at = yield* now;
              yield* rows.setValue(accountId, "agent", encodeAgent(agent));
              // Ended or moved while its state stood confirmed here: nothing else says so.
              for (const entry of released ?? []) {
                const row = yield* rows.get(accountId, "handling", entry.id);
                if (row !== null && row.open && row.generation === entry.generation) {
                  yield* rows.put(drop(row, at));
                }
              }
              for (const id of asked ?? []) {
                if ((yield* rows.get(accountId, "asked", id)) === null) {
                  yield* rows.put(newRow({ accountId, role: "asked", requestId: id, at }));
                }
              }
              const self = yield* deps.environmentId;
              if (agent?.environmentId === self) return;
              for (const row of yield* rows.list(accountId, "handling", "open")) {
                if (row.request === null) continue;
                const allowed = agentRequestOnlyAllowed(row.request);
                if (agent === null) {
                  // Turned off: at once, or a turn of the consent could still act on it.
                  if (allowed) yield* rows.put(returnedRow(row, at));
                } else if (allowed || row.request.status === "pending") {
                  // Another computer has the agent: what was not approved here went to it.
                  yield* rows.put(drop(row, at));
                }
              }
            }),
          ),
        ),
    }),
  ];
};

/**
 * An allowed request back with its owner, starting over: the turn of the consent stops, and until it
 * does its thread, under the old count, speaks for nothing.
 */
const returnedRow = (row: AgentRow, at: number): AgentRow => {
  if (row.request === null) return row;
  const result = returnAllowedRule(row.request, nextUpdatedAt(row.request.updatedAt, at));
  if (!result.ok) return row;
  return {
    ...row,
    request: result.value,
    resetCount: row.resetCount + 1,
    dirty: true,
    confirmed: false,
    registeredAt: null,
    work: { ...row.work, stop: true, stopFrom: row.work.stopFrom ?? row.resetCount },
    updatedAt: at,
  };
};

/** The work keys whose turns a row's `stop` means; an open one works on under its own count. */
export const keysToStop = (row: AgentRow): ReadonlyArray<string> => {
  const from = row.work.stopFrom ?? row.resetCount;
  const end = row.resetCount + (row.open ? 0 : 1);
  return Array.from({ length: Math.max(0, end - from) }, (_, index) =>
    agentWorkKey(row.requestId, from + index),
  );
};

const closedRow = (
  row: AgentRow,
  request: AgentRequest,
  commandId: string | null,
  at: number,
): AgentRow => ({
  ...row,
  request,
  open: false,
  dirty: true,
  confirmed: false,
  lastCommandId: commandId ?? row.lastCommandId,
  commandError: null,
  work: { ...row.work, stop: true },
  updatedAt: at,
  closedAt: at,
});

type Send = (input: {
  readonly type: string;
  readonly key: string;
  readonly body: unknown;
  readonly ttlSeconds?: number;
}) => Effect.Effect<string, RelayMessageOutboxFull | RelayMessageInvalid | CallbackError>;

export interface AgentChannelOpsDeps extends AgentChannelLocalDeps {
  /** The channel's `send`, inside the caller's transaction. */
  readonly send: Send;
}

/** The request as this computer handles it, with its work key. */
export interface HandledRequest {
  readonly request: AgentRequest;
  readonly generation: number;
  readonly resetCount: number;
  readonly key: string;
  /** Neither closed nor on its way to another computer. */
  readonly open: boolean;
  /** The relay accepted the approval it carries; its action may run. */
  readonly registered: boolean;
  /** Its approval came from the old path on this computer, which may have run it already. */
  readonly fromOldPath: boolean;
}

const handled = (row: AgentRow): HandledRequest | null =>
  row.request === null
    ? null
    : {
        request: row.request,
        generation: row.generation,
        resetCount: row.resetCount,
        key: agentWorkKey(row.requestId, row.resetCount),
        open: row.open,
        registered:
          row.registeredAt !== null &&
          row.request.decision !== null &&
          row.registeredAt === row.request.decision.at,
        fromOldPath:
          row.oldPathApproval !== null && row.oldPathApproval === row.request.decision?.at,
      };

/** The consent is recorded, and the request's thread has proposed nothing since. */
export const awaitsProposalAfterConsent = (request: AgentRequest): boolean =>
  agentRequestOnlyAllowed(request) && request.execution?.state !== "pending";

/** What a request this computer handles needs next; `enabled` only decides new triage. */
export type AgentChannelStep = "triage" | "execute" | "draft" | null;

export const agentChannelStep = (held: HandledRequest, enabled: boolean): AgentChannelStep => {
  const { request } = held;
  if (request.status === "pending" && request.proposal === null) return enabled ? "triage" : null;
  if (request.status !== "accepted" || request.execution === null) return null;
  // Registered first: the relay holds the approval before anything runs.
  if (request.execution.state === "pending") return held.registered ? "execute" : null;
  if (awaitsProposalAfterConsent(request)) return enabled ? "triage" : null;
  const settled = request.execution.state === "done" || request.execution.state === "failed";
  const drafted = agentProposedAfterExecution(request);
  return request.decision?.action.kind !== "grant_access" && settled && !drafted ? "draft" : null;
};

/** What the service does with the channel: sends, and changes requests it handles. */
export const makeAgentChannelOps = (deps: AgentChannelOpsDeps) => {
  const { sql, send } = deps;
  const rows: AgentRows = makeAgentRows(sql);
  const now = DateTime.now.pipe(Effect.map(DateTime.toEpochMillis));
  const fail = (reason: string) => new AgentChannelLocalError({ reason });

  const requireAccount = deps.account.pipe(
    Effect.filterOrFail(
      (accountId): accountId is string => accountId !== null,
      () => fail("This computer is not linked."),
    ),
  );

  const stateBody = (row: AgentRow): AgentStateBody => ({
    generation: row.generation,
    state: agentStateOf(row.request!),
    ...(row.lastCommandId === null ? {} : { lastCommandId: row.lastCommandId }),
    ...(row.commandError === null ? {} : { commandError: row.commandError }),
  });

  /**
   * A state the channel refuses to take, as one too large, is its row's alone: kept back and logged,
   * while the rest of the transaction goes on. Any other failure still undoes it all.
   */
  const keptBackIfInvalid = (requestId: string, sending: ReturnType<Send>) =>
    sending.pipe(
      Effect.asVoid,
      Effect.catchTags({
        RelayMessageInvalid: (error) =>
          Effect.logWarning("Personal agent kept back a state the relay would not take", {
            requestId,
            reason: error.reason,
          }),
      }),
    );

  /** Sends what waits: changed states and decided forwards. */
  const flush = Effect.fn("AgentChannelOps.flush")(function* () {
    const accountId = yield* deps.account;
    if (accountId === null) return;
    yield* sql.withTransaction(
      Effect.gen(function* () {
        for (const row of yield* rows.list(accountId, "handling", "attention")) {
          if (row.request === null) continue;
          if (row.forward !== null && !row.forward.sent) {
            const forward = { ...row.forward, sent: true };
            yield* rows.put({ ...row, forward });
            yield* send({
              type: AgentAskMessage.type,
              key: forward.id,
              body: {
                id: forward.id as AgentRequestId,
                toAccountId: forward.toAccountId,
                body: forward.text,
                context: null,
                threadId: row.request.from.threadId,
                threadTitle: row.request.from.threadTitle,
                forwardedFrom: row.requestId as AgentRequestId,
                forwardedGeneration: row.generation,
              } satisfies AgentAskBody,
            });
            continue;
          }
          if (!row.dirty) continue;
          // Cleared first: a refusal the send answers at once lands on top of it.
          yield* rows.put({ ...row, dirty: false });
          yield* keptBackIfInvalid(
            row.requestId,
            send({ type: AgentStateMessage.type, key: row.requestId, body: stateBody(row) }),
          );
        }
      }),
    );
  });

  /** Tells the relay what this computer holds, and sends again what it has not confirmed. */
  const report = Effect.fn("AgentChannelOps.report")(function* () {
    const accountId = yield* deps.account;
    if (accountId === null) return;
    yield* sql.withTransaction(
      Effect.gen(function* () {
        const handling = yield* rows.list(accountId, "handling", "open");
        // What the relay has not confirmed goes again; the answer names what it ended or moved.
        // An approval waiting to run is held again in this link's relay before it runs.
        for (const row of handling) {
          if (row.request === null) continue;
          const waiting =
            row.request.status === "accepted" && row.request.execution?.state === "pending";
          if (row.confirmed && !waiting) continue;
          yield* rows.put({
            ...row,
            dirty: true,
            confirmed: false,
            registeredAt: waiting ? null : row.registeredAt,
          });
        }
        const asked = yield* rows.list(accountId, "asked", "open");
        const first = (yield* rows.getValue(accountId, "reportedOnChannel")) !== "1";
        yield* send({
          type: AgentReportMessage.type,
          key: AGENT_REPORT_KEY,
          body: {
            handling: handling
              .filter((row) => row.generation > 0)
              .map((row) => ({ id: row.requestId as AgentRequestId, generation: row.generation })),
            asked: asked.map((row) => row.requestId as AgentRequestId),
            ...(first ? { firstOnChannel: true } : {}),
          },
        });
      }),
    );
    yield* flush();
  });

  /** A new request, written with its message; `/ask` waits a little for the relay's answer. */
  const ask = Effect.fn("AgentChannelOps.ask")(function* (input: {
    readonly id: string;
    readonly toAccountId: string;
    readonly body: string;
    readonly context: string | null;
    readonly threadId: ThreadId;
    readonly threadTitle: string;
    readonly environmentId: EnvironmentId;
  }) {
    const accountId = yield* requireAccount;
    const at = yield* now;
    const createdAt = DateTime.formatIso(DateTime.makeUnsafe(at));
    const request: AgentRequest = {
      id: input.id as AgentRequestId,
      // Only the relay knows the organization; this one never leaves the computer.
      organizationId: "queued",
      from: {
        accountId,
        environmentId: input.environmentId,
        threadId: input.threadId,
        threadTitle: input.threadTitle,
      },
      toAccountId: input.toAccountId,
      body: input.body,
      context: input.context,
      status: "pending",
      proposal: null,
      decision: null,
      execution: null,
      reply: null,
      forwardedFrom: null,
      forwardedTo: null,
      createdAt,
      updatedAt: createdAt,
      expiresAt: isoPlus(createdAt, AGENT_REQUEST_TTL_MS),
      progress: "queued",
    };
    const deferred = yield* Deferred.make<AskConclusion>();
    deps.signals.askWaiters.set(input.id, deferred);
    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* rows.put({
            ...newRow({ accountId, role: "asked", requestId: input.id, at }),
            request,
          });
          yield* send({
            type: AgentAskMessage.type,
            key: input.id,
            body: {
              id: input.id as AgentRequestId,
              toAccountId: input.toAccountId,
              body: input.body,
              context: input.context,
              threadId: input.threadId,
              threadTitle: input.threadTitle,
            } satisfies AgentAskBody,
          });
        }),
      )
      .pipe(Effect.onError(() => Effect.sync(() => deps.signals.askWaiters.delete(input.id))));
    const conclusion = yield* Deferred.await(deferred).pipe(
      Effect.timeoutOption(ASK_WAIT),
      Effect.ensuring(Effect.sync(() => deps.signals.askWaiters.delete(input.id))),
    );
    if (Option.isNone(conclusion)) return { request, refused: null };
    if (conclusion.value._tag === "Refused") {
      return { request, refused: conclusion.value.code };
    }
    return { request: { ...request, progress: "sent" as const }, refused: null };
  });

  /** Changes a request this computer handles, by one of the rules; the new state goes out. */
  const change = Effect.fn("AgentChannelOps.change")(function* (
    requestId: string,
    apply: (
      row: AgentRow,
      updatedAt: string,
    ) =>
      | { readonly ok: true; readonly request: AgentRequest }
      | { readonly ok: false; readonly message: string },
    /** Why it may not happen now, asked in the same transaction. */
    refuses: (row: AgentRow) => Effect.Effect<string | null, SqlError.SqlError> = () =>
      Effect.succeed(null),
  ) {
    const accountId = yield* requireAccount;
    const result = yield* sql.withTransaction(
      Effect.gen(function* () {
        const row = yield* rows.get(accountId, "handling", requestId);
        if (row === null || row.request === null || !row.open) {
          return { ok: false, message: "That request is no longer open." } as const;
        }
        const refusal = yield* refuses(row);
        if (refusal !== null) return { ok: false, message: refusal } as const;
        const at = yield* now;
        const applied = apply(row, nextUpdatedAt(row.request.updatedAt, at));
        if (!applied.ok) return applied;
        const next = applied.request;
        const changed: AgentRow = isAgentRequestOpen(next.status)
          ? {
              ...row,
              request: next,
              dirty: true,
              confirmed: false,
              registeredAt:
                next.decision?.at === row.request.decision?.at ? row.registeredAt : null,
              updatedAt: at,
            }
          : closedRow(row, next, null, at);
        // Never written: the relay would refuse its state, and nothing could tell it of the request.
        if (relayMessageJsonBytes(stateBody(changed)) > RELAY_MESSAGES_MAX_BODY_BYTES) {
          return { ok: false, message: TOO_LARGE } as const;
        }
        yield* rows.put(changed);
        return { ok: true, request: next } as const;
      }),
    );
    if (!result.ok) return yield* fail(result.message);
    yield* flush();
    yield* deps.signals.wake;
    return result.request;
  });

  const fromRule =
    (rule: (request: AgentRequest, at: string) => ReturnType<typeof proposeRule>) =>
    (row: AgentRow, at: string) => {
      const result = rule(row.request!, at);
      return result.ok
        ? ({ ok: true, request: result.value } as const)
        : ({ ok: false, message: result.refusal.message } as const);
    };

  /** The request may have started over since its thread was checked. */
  const startedOver = (row: AgentRow, resetCount: number) =>
    row.resetCount === resetCount ? null : "This request started over; this thread is not its.";

  /** `resetCount` is the one the proposal was made for. */
  const propose = (requestId: string, proposal: AgentProposal, resetCount: number) =>
    change(
      requestId,
      fromRule((request, at) => proposeRule(request, proposal, at)),
      (row) => Effect.succeed(startedOver(row, resetCount)),
    );

  const reportExecution = (requestId: string, report: AgentExecutionReport) =>
    change(
      requestId,
      fromRule((request, at) => reportExecutionRule(request, report, at)),
    );

  const decideByRules = Effect.fn("AgentChannelOps.decideByRules")(function* (
    requestId: string,
    decision: { readonly action: AgentProposedAction; readonly text: string },
    resetCount: number,
  ) {
    const accountId = yield* requireAccount;
    const self = yield* deps.environmentId;
    return yield* change(
      requestId,
      (row, at) => {
        const result = decideByRulesRule(row.request!, decision, accountId, at);
        if (!result.ok) return { ok: false, message: result.refusal.message };
        // Forwards always wait for the owner, so the rules never return one.
        return result.value.kind === "updated"
          ? { ok: true, request: result.value.request }
          : { ok: false, message: "Forwarding always waits for the owner." };
      },
      (row) =>
        Effect.map(rows.getAgent(accountId), (agent) =>
          // As on the old path: only the agent's computer speaks for its owner's rules.
          agent !== undefined && agent?.environmentId !== self
            ? "The agent is not on here."
            : startedOver(row, resetCount),
        ),
    );
  });

  /** The agent is not on here: what it was only allowed to handle is its owner's again. */
  const returnAllowed = Effect.fn("AgentChannelOps.returnAllowed")(function* () {
    const accountId = yield* deps.account;
    if (accountId === null) return;
    const at = yield* now;
    const returned = yield* sql.withTransaction(
      Effect.gen(function* () {
        const allowed = (yield* rows.list(accountId, "handling", "open")).filter(
          ({ request }) => request !== null && agentRequestOnlyAllowed(request),
        );
        for (const row of allowed) yield* rows.put(returnedRow(row, at));
        return allowed.length;
      }),
    );
    if (returned === 0) return;
    yield* flush();
    yield* deps.signals.wake;
  });

  /** Requests nobody works on past their seven days end here, where they are handled. */
  const expireDue = Effect.fn("AgentChannelOps.expireDue")(function* () {
    const accountId = yield* deps.account;
    if (accountId === null) return;
    const nowIso = DateTime.formatIso(DateTime.makeUnsafe(yield* now));
    for (const row of yield* rows.list(accountId, "handling", "open")) {
      if (row.request === null || agentRequestDeadline(row.request) > nowIso) continue;
      yield* change(row.requestId, fromRule(expireRule)).pipe(Effect.ignore);
    }
  });

  const handledOf = Effect.fn("AgentChannelOps.handled")(function* (requestId: string) {
    const accountId = yield* deps.account;
    if (accountId === null) return null;
    const row = yield* rows.get(accountId, "handling", requestId);
    return row === null ? null : handled(row);
  });

  /** Open requests this computer handles, for the agent window. */
  const inbox = Effect.fn("AgentChannelOps.inbox")(function* () {
    const accountId = yield* deps.account;
    if (accountId === null) return [];
    return (yield* rows.list(accountId, "handling", "open")).flatMap((row) => {
      const item = handled(row);
      return item === null ? [] : [item];
    });
  });

  /** The same sender's settled earlier requests, from what this computer handled. */
  const prior = Effect.fn("AgentChannelOps.prior")(function* (requestId: string) {
    const accountId = yield* deps.account;
    if (accountId === null) return [];
    const current = (yield* rows.get(accountId, "handling", requestId))?.request ?? null;
    if (current === null || current.forwardedFrom !== null) return [];
    const since = DateTime.formatIso(DateTime.makeUnsafe((yield* now) - RETENTION_MS));
    return (yield* rows.list(accountId, "handling", "all"))
      .flatMap((row) => (row.request === null ? [] : [row.request]))
      .filter(
        (candidate) =>
          candidate.id !== current.id &&
          candidate.from.accountId === current.from.accountId &&
          candidate.forwardedFrom === null &&
          (candidate.status === "replied" || candidate.status === "rejected") &&
          candidate.createdAt < current.createdAt &&
          candidate.updatedAt >= since,
      )
      .toSorted((left, right) => right.createdAt.localeCompare(left.createdAt))
      .slice(0, PRIOR_REQUESTS_LIMIT);
  });

  /** Rows with something to do now. */
  const attention = Effect.fn("AgentChannelOps.attention")(function* () {
    const accountId = yield* deps.account;
    if (accountId === null) return { handling: [], asked: [] };
    return {
      handling: yield* rows.list(accountId, "handling", "attention"),
      asked: (yield* rows.list(accountId, "asked", "attention")).filter(
        (row) => Object.keys(row.work).length > 0,
      ),
    };
  });

  /**
   * Marks work done; a dropped row is deleted. Answers whether the row was still as it was read:
   * one that changed keeps its stop, as there is more to stop than was stopped.
   */
  const finishWork = Effect.fn("AgentChannelOps.finishWork")(function* (
    row: AgentRow,
    done: ReadonlyArray<keyof AgentRow["work"]>,
  ) {
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const current = yield* rows.get(row.accountId, row.role, row.requestId);
        if (current === null) return false;
        const changed = current.resetCount !== row.resetCount || current.open !== row.open;
        if (done.includes("stop") && changed) {
          yield* deps.signals.wake;
          return false;
        }
        if (current.work.drop === true && done.includes("stop")) {
          yield* rows.remove(current);
          return true;
        }
        const work = { ...current.work };
        for (const key of done) delete work[key];
        if (done.includes("stop")) delete work.stopFrom;
        yield* rows.put({ ...current, work });
        return true;
      }),
    );
  });

  const prune = Effect.fn("AgentChannelOps.prune")(function* () {
    yield* rows.prune((yield* now) - RETENTION_MS);
  });

  /** Keeps what an agent call to the relay answered, until the relay's own message says more. */
  const setAgentRecord = Effect.fn("AgentChannelOps.setAgentRecord")(function* (
    agent: AgentEnvironmentRecord | null,
  ) {
    const accountId = yield* deps.account;
    if (accountId !== null) yield* rows.setValue(accountId, "agent", encodeAgent(agent));
  });

  /** The agent computer the relay last named for the account; undefined before it said. */
  const agentRecord = Effect.fn("AgentChannelOps.agentRecord")(function* () {
    const accountId = yield* deps.account;
    return accountId === null ? undefined : yield* rows.getAgent(accountId);
  });

  /** The path the relay last gave the account, kept across restarts. */
  const savedPath = Effect.fn("AgentChannelOps.savedPath")(function* () {
    const accountId = yield* deps.account;
    if (accountId === null) return null;
    const value = yield* rows.getValue(accountId, "path");
    return value === "channel" || value === "old" ? value : null;
  });

  /** Every failure here, a database one or a send refused, as one error for the service. */
  const local =
    <Args extends ReadonlyArray<unknown>, A, E>(f: (...args: Args) => Effect.Effect<A, E>) =>
    (...args: Args): Effect.Effect<A, AgentChannelLocalError> =>
      f(...args).pipe(
        Effect.mapError((cause) =>
          isLocalError(cause)
            ? cause
            : new AgentChannelLocalError({
                reason:
                  typeof cause === "object" && cause !== null && "message" in cause
                    ? String(cause.message)
                    : String(cause),
              }),
        ),
      );

  return {
    flush: local(flush),
    report: local(report),
    ask: local(ask),
    propose: local(propose),
    reportExecution: local(reportExecution),
    decideByRules: local(decideByRules),
    expireDue: local(expireDue),
    returnAllowed: local(returnAllowed),
    handledOf: local(handledOf),
    inbox: local(inbox),
    prior: local(prior),
    attention: local(attention),
    finishWork: local(finishWork),
    prune: local(prune),
    agentRecord: local(agentRecord),
    setAgentRecord: local(setAgentRecord),
    savedPath: local(savedPath),
  };
};

export type AgentChannelOps = ReturnType<typeof makeAgentChannelOps>;
export { handled as handledRequestOf };
