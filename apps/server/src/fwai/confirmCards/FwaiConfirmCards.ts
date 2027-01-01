// fwai: the confirm card (the permissions design §7c). A tool call that needs a person is held
// here, the server's own pending state, until the environment's owner answers it over the
// WebSocket (`fwai.confirmCards.answer`) from one of their own clients. No MCP tool answers it.
import {
  type AuthAccountPrincipal,
  FWAI_CONFIRM_CARD_EXPIRY_MS,
  FWAI_CONFIRM_CARD_SHORT_WAIT_MS,
  type FwaiConfirmCard,
  type FwaiConfirmCardAnswerInput,
  type FwaiConfirmCardRequester,
  FwaiConfirmCardError,
  FwaiConfirmCardId,
  type FwaiConfirmCardNeed,
  type FwaiConfirmCardsSnapshot,
  type FwaiPermissionId,
  type ProviderApprovalPushHooks,
  type ProviderInstanceId,
  type ThreadId,
} from "@t3tools/contracts";
import { hashToolInput } from "@t3tools/provider-core/server/McpProviderSessions";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";
import { isCollaboratorPrincipal } from "../../threadShare/ThreadAccessPolicy.ts";
import { cardArguments, cardSummary, isLasting } from "./confirmCardText.ts";

/**
 * `approved` / `denied`: the owner answered (an hour without an answer is a denial).
 * `pending_retry`: the caller's MCP client would time out first, so the call ends now; the card
 * stays, and once approved the same call (tool and arguments) goes through when retried.
 */
export type ConfirmOutcome = "approved" | "denied" | "pending_retry";

export interface ConfirmCaller {
  readonly threadId: ThreadId;
  readonly runId?: string | undefined;
  /** A group bot's request: its card shows in the group too, and it waits without its slot. */
  readonly deliveryId?: string | undefined;
  /** The account the calling run acts for; absent for the owner's own runs. */
  readonly accountId?: string | undefined;
  /** Decides how long the call may wait (§7c); none waits the short time. */
  readonly providerInstanceId?: ProviderInstanceId | undefined;
  /** Who asked, for a group bot's request. */
  readonly requester?: FwaiConfirmCardRequester | undefined;
  /** The thread works for a colleague's request. */
  readonly agentWorkRequest?: boolean | undefined;
}

export interface ConfirmInput {
  /** The tool's internal name, e.g. `t3_mcp_server_update`. */
  readonly tool: string;
  readonly args: Readonly<Record<string, unknown>>;
  /** What the call needs, from the permission table. */
  readonly permissions: ReadonlyArray<FwaiPermissionId>;
  readonly caller: ConfirmCaller;
  /** The question itself, when the call asks something its tool and arguments do not say. */
  readonly question?: string | undefined;
  /** What approving it lets the call do, when its permissions do not say it plainly. */
  readonly need?: FwaiConfirmCardNeed | undefined;
  readonly pushHooks?: ProviderApprovalPushHooks | undefined;
  /**
   * An approval stays for the same call until `release`: a call whose own question ends it with
   * `pending_retry` passes again on its retry instead of asking twice.
   */
  readonly hold?: boolean | undefined;
}

/**
 * A card no call waits on: it never expires, outlives its run, and hands its end to whoever
 * opened it. That is the caller's to keep: a card is gone with the server and is opened again.
 */
export interface StandingCardInput extends Omit<ConfirmInput, "hold"> {
  /** Saves the answer; false keeps the card, so its owner can answer again. */
  readonly onAnswer: (decision: "approved" | "denied") => Effect.Effect<boolean>;
  /** Its thread was archived or deleted, or the card was withdrawn. Runs on its own fiber. */
  readonly onWithdraw: Effect.Effect<void>;
}

/** Why a group bot's card closed: an hour without an answer is the owner letting it lapse. */
export type ConfirmCardCloseReason = "answered" | "expired" | "withdrawn";

export type ConfirmCardEnd = "approved" | "denied" | Exclude<ConfirmCardCloseReason, "answered">;

/** A card of a group bot's request opening or closing, for the bot's queue. */
export interface ConfirmCardWait {
  readonly card: FwaiConfirmCard;
  readonly pending: boolean;
  readonly reason?: ConfirmCardCloseReason | undefined;
}

export interface ConfirmCardsCaller {
  readonly principal?: AuthAccountPrincipal | undefined;
}

export class FwaiConfirmCards extends Context.Service<
  FwaiConfirmCards,
  {
    readonly confirm: (input: ConfirmInput) => Effect.Effect<ConfirmOutcome>;
    /** Opens a card no call waits on. */
    readonly openStanding: (input: StandingCardInput) => Effect.Effect<FwaiConfirmCardId>;
    /** Drops an approval `hold` kept for this call. */
    readonly release: (input: ConfirmInput) => Effect.Effect<void>;
    /** The owner's answer, from their own client session. */
    readonly answer: (
      caller: ConfirmCardsCaller,
      input: FwaiConfirmCardAnswerInput,
    ) => Effect.Effect<void, FwaiConfirmCardError>;
    /** The cards for the owner's own sessions; a collaborator's session sees none. */
    readonly subscribe: (
      caller: ConfirmCardsCaller,
    ) => Stream.Stream<FwaiConfirmCardsSnapshot, FwaiConfirmCardError>;
    /** Closes a card as denied for the server's own reasons (its request was stopped). */
    readonly withdraw: (cardId: FwaiConfirmCardId) => Effect.Effect<void>;
    /** Closes every card of a group delivery, and drops what it was allowed for the run, once it ended or was stopped. */
    readonly withdrawByDelivery: (deliveryId: string) => Effect.Effect<void>;
    /** Closes every card of a thread, once it is archived or deleted. */
    readonly withdrawByThread: (threadId: ThreadId) => Effect.Effect<void>;
    readonly pending: Effect.Effect<ReadonlyArray<FwaiConfirmCard>>;
    /** How a card that is gone ended; null when that was too long ago or before a restart. */
    readonly endOf: (cardId: string) => Effect.Effect<ConfirmCardEnd | null>;
    /** Every waiting card now, then again on every change. */
    readonly changes: Stream.Stream<FwaiConfirmCardsSnapshot>;
    readonly waits: Stream.Stream<ConfirmCardWait>;
  }
>()("t3/fwai/confirmCards/FwaiConfirmCards") {}

/** Their MCP clients give fwai's tools 65 minutes, so a call waits for the card's whole hour. */
const LONG_WAIT_DRIVERS: ReadonlySet<string> = new Set(["claudeAgent", "codex"]);
/** An answer to a card whose call already ended, kept for the retry. */
const DECISION_KEPT_MS = FWAI_CONFIRM_CARD_EXPIRY_MS;
const DECISIONS_KEPT = 512;
const ENDS_KEPT = 512;

type Decision = "approved" | "denied";

interface Entry {
  readonly card: FwaiConfirmCard;
  readonly key: string;
  readonly hold: boolean;
  readonly decision: Deferred.Deferred<Decision>;
  waiters: number;
  expiry: Fiber.Fiber<void> | undefined;
  readonly standing?: Pick<StandingCardInput, "onAnswer" | "onWithdraw"> | undefined;
  /** A standing card's answer is being saved. */
  answering?: boolean;
}

/** A standing card's `expiresAt`, which the card must carry: past any card's life. */
const STANDING_EXPIRY_MS = 100 * 365 * 24 * 60 * 60 * 1000;

/** One call by one caller: approvals and cards never cross threads, deliveries or accounts. */
const callKey = (input: ConfirmInput) =>
  JSON.stringify([
    input.caller.threadId,
    input.caller.deliveryId ?? null,
    input.caller.accountId ?? null,
    input.tool,
    hashToolInput({ args: input.args, question: input.question ?? null }),
  ]);

const gone = () =>
  new FwaiConfirmCardError({
    reason: "not_found",
    message: "This card was already answered, withdrawn or expired.",
  });
const notOwner = () =>
  new FwaiConfirmCardError({
    reason: "not_owner",
    message: "Only the environment's owner can see or answer a confirm card.",
  });

const make = Effect.gen(function* () {
  const scope = yield* Scope.Scope;
  const registry = yield* Effect.serviceOption(ProviderInstanceRegistry.ProviderInstanceRegistry);
  if (Option.isNone(registry)) {
    yield* Effect.logWarning(
      "Confirm cards run without the provider registry: every call waits the short time.",
    );
  }
  const entries = new Map<FwaiConfirmCardId, Entry>();
  const ends = new Map<string, ConfirmCardEnd>();
  /** Answers given after the call stopped waiting, by call, for its retry; each used once. */
  const decisions = new Map<
    string,
    {
      readonly decision: Decision;
      readonly until: number;
      readonly threadId: ThreadId;
      readonly deliveryId: string | undefined;
    }
  >();
  /**
   * The tools the owner allowed for the rest of a group request (`approve_for_run`), by delivery:
   * in memory, gone once the request ends or the server restarts.
   */
  const runGrants = new Map<string, Set<string>>();
  const cards = yield* Ref.make<ReadonlyArray<FwaiConfirmCard>>([]);
  const snapshots = yield* PubSub.unbounded<FwaiConfirmCardsSnapshot>();
  const waitEvents = yield* PubSub.unbounded<ConfirmCardWait>();

  const publish = Effect.gen(function* () {
    const list = [...entries.values()].map((entry) => entry.card);
    yield* Ref.set(cards, list);
    yield* PubSub.publish(snapshots, { cards: list });
  });

  const keep = Effect.fnUntraced(function* (
    key: string,
    decision: Decision,
    card: FwaiConfirmCard,
  ) {
    decisions.delete(key);
    decisions.set(key, {
      decision,
      until: (yield* Clock.currentTimeMillis) + DECISION_KEPT_MS,
      threadId: card.threadId,
      deliveryId: card.deliveryId,
    });
    if (decisions.size > DECISIONS_KEPT) {
      const oldest = decisions.keys().next().value;
      if (oldest !== undefined) decisions.delete(oldest);
    }
  });

  const waitBudget = Effect.fnUntraced(function* (caller: ConfirmCaller) {
    if (caller.providerInstanceId === undefined || Option.isNone(registry)) {
      return FWAI_CONFIRM_CARD_SHORT_WAIT_MS;
    }
    const instance = yield* registry.value
      .getInstance(caller.providerInstanceId)
      .pipe(Effect.orElseSucceed(() => undefined));
    return instance !== undefined && LONG_WAIT_DRIVERS.has(instance.driverKind)
      ? FWAI_CONFIRM_CARD_EXPIRY_MS
      : FWAI_CONFIRM_CARD_SHORT_WAIT_MS;
  });

  /**
   * Ends the card with `decision`; a card already ended stays as it was. Uninterruptible: the
   * card, its waiters and the queue that follows it all hear the end or none does.
   */
  const settle = (
    cardId: FwaiConfirmCardId,
    decision: Decision,
    options: { readonly keep: boolean; readonly reason: ConfirmCardCloseReason },
  ) =>
    Effect.uninterruptible(
      Effect.gen(function* () {
        const entry = entries.get(cardId);
        if (entry === undefined) return false;
        entries.delete(cardId);
        ends.set(cardId, options.reason === "answered" ? decision : options.reason);
        if (ends.size > ENDS_KEPT) ends.delete(ends.keys().next().value!);
        if (options.keep || (entry.hold && decision === "approved")) {
          yield* keep(entry.key, decision, entry.card);
        }
        yield* Deferred.succeed(entry.decision, decision);
        // The expiry's own fiber settles with it cleared, so it never interrupts itself.
        const expiry = entry.expiry;
        entry.expiry = undefined;
        if (expiry !== undefined) yield* Fiber.interrupt(expiry).pipe(Effect.forkIn(scope));
        yield* publish;
        if (entry.card.deliveryId !== undefined) {
          yield* PubSub.publish(waitEvents, {
            card: entry.card,
            pending: false,
            reason: options.reason,
          });
        }
        if (entry.standing !== undefined && options.reason === "withdrawn") {
          yield* entry.standing.onWithdraw.pipe(Effect.forkIn(scope));
        }
        return true;
      }),
    );

  const open = Effect.fnUntraced(function* (
    input: ConfirmInput,
    key: string,
    standing?: Entry["standing"],
  ) {
    const now = yield* Clock.currentTimeMillis;
    const { arguments: shown, truncated, note } = cardArguments(input.tool, input.args);
    const permissions = [...new Set(input.permissions)];
    const card: FwaiConfirmCard = {
      cardId: FwaiConfirmCardId.make(SecureRandom.uuidV4Unsafe()),
      threadId: input.caller.threadId,
      ...(input.caller.runId === undefined ? {} : { runId: input.caller.runId }),
      ...(input.caller.deliveryId === undefined ? {} : { deliveryId: input.caller.deliveryId }),
      tool: input.tool,
      permissions,
      lasting: isLasting(permissions),
      ...(input.caller.requester === undefined ? {} : { requester: input.caller.requester }),
      ...(input.caller.agentWorkRequest === true ? { agentWorkRequest: true } : {}),
      ...(input.question === undefined ? {} : { question: input.question }),
      ...(input.need === undefined ? {} : { need: input.need }),
      ...(note === undefined ? {} : { note }),
      arguments: shown,
      ...(truncated.length === 0 ? {} : { truncated }),
      summary: cardSummary({
        tool: input.tool,
        permissions,
        requester: input.caller.requester,
        question: input.question,
        need: input.need,
        arguments: shown,
        truncated,
        note,
      }),
      ...(input.pushHooks === undefined ? {} : { pushHooks: input.pushHooks }),
      createdAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
      expiresAt: DateTime.formatIso(
        DateTime.makeUnsafe(
          now + (standing === undefined ? FWAI_CONFIRM_CARD_EXPIRY_MS : STANDING_EXPIRY_MS),
        ),
      ),
    };
    const entry: Entry = {
      card,
      key,
      hold: input.hold === true,
      decision: yield* Deferred.make<Decision>(),
      waiters: 0,
      expiry: undefined,
      standing,
    };
    entries.set(card.cardId, entry);
    // An hour without an answer is a denial; nobody retries into an expired card.
    if (standing === undefined)
      entry.expiry = yield* Effect.sleep(FWAI_CONFIRM_CARD_EXPIRY_MS).pipe(
        Effect.andThen(
          Effect.suspend(() => {
            entry.expiry = undefined;
            return settle(card.cardId, "denied", { keep: false, reason: "expired" });
          }),
        ),
        Effect.asVoid,
        Effect.forkIn(scope),
      );
    yield* publish;
    if (card.deliveryId !== undefined) {
      yield* PubSub.publish(waitEvents, { card, pending: true });
    }
    return entry;
  });

  /** A card of this call nobody waits on now: the earlier call ended, so its retry joins it. */
  const idleEntryOf = (key: string) => {
    for (const entry of entries.values()) {
      if (entry.key === key && entry.waiters === 0 && entry.standing === undefined) return entry;
    }
    return undefined;
  };

  const confirm: FwaiConfirmCards["Service"]["confirm"] = Effect.fn("FwaiConfirmCards.confirm")(
    function* (input) {
      const key = callKey(input);
      const deliveryId = input.caller.deliveryId;
      if (deliveryId !== undefined && runGrants.get(deliveryId)?.has(input.tool) === true) {
        return "approved";
      }
      const now = yield* Clock.currentTimeMillis;
      const kept = decisions.get(key);
      if (kept !== undefined) {
        // A held approval stays for the next retry; anything else is used once.
        if (!(input.hold === true && kept.decision === "approved")) decisions.delete(key);
        if (kept.until > now) return kept.decision;
        decisions.delete(key);
      }
      const budget = yield* waitBudget(input.caller);
      return yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          // A retry joins the card its earlier call left; a second call at the same time does not.
          const entry = idleEntryOf(key) ?? (yield* open(input, key));
          entry.waiters += 1;
          const decision = Deferred.await(entry.decision);
          // The whole hour: the card's expiry answers it, never a race with its own timer.
          const waited = yield* restore(
            budget >= FWAI_CONFIRM_CARD_EXPIRY_MS
              ? Effect.asSome(decision)
              : Effect.timeoutOption(decision, budget),
          ).pipe(
            Effect.onInterrupt(() =>
              Effect.gen(function* () {
                entry.waiters -= 1;
                // The run stopped while it waited: nobody is left to retry, so the card goes.
                if (entry.waiters === 0) {
                  yield* settle(entry.card.cardId, "denied", { keep: false, reason: "withdrawn" });
                }
              }),
            ),
          );
          entry.waiters -= 1;
          // Read after it stops waiting: an answer before that is this call's (it was not kept),
          // and one after it was kept for the retry, which this call then takes instead.
          const late = Option.isSome(waited) ? undefined : yield* Deferred.poll(entry.decision);
          const outcome = Option.isSome(waited)
            ? waited.value
            : late !== undefined && Option.isSome(late)
              ? yield* late.value
              : undefined;
          if (outcome === undefined) return "pending_retry" as const;
          if (!(entry.hold && outcome === "approved")) decisions.delete(key);
          return outcome;
        }),
      );
    },
  );

  const openStanding: FwaiConfirmCards["Service"]["openStanding"] = Effect.fn(
    "FwaiConfirmCards.openStanding",
  )(function* ({ onAnswer, onWithdraw, ...input }) {
    const entry = yield* open(input, callKey(input), { onAnswer, onWithdraw });
    return entry.card.cardId;
  });

  /** Saves a standing card's answer before the card goes, so none is lost with it. */
  const answerStanding = Effect.fnUntraced(function* (entry: Entry, decision: Decision) {
    const saved =
      entry.answering === true
        ? false
        : yield* Effect.suspend(() => {
            entry.answering = true;
            return entry.standing!.onAnswer(decision);
          }).pipe(Effect.ensuring(Effect.sync(() => (entry.answering = false))));
    if (!saved) {
      return yield* new FwaiConfirmCardError({
        reason: "not_saved",
        message: "The answer could not be saved. Try again in a moment.",
      });
    }
    yield* settle(entry.card.cardId, decision, { keep: false, reason: "answered" });
  });

  const release: FwaiConfirmCards["Service"]["release"] = (input) =>
    Effect.sync(() => {
      decisions.delete(callKey(input));
    });

  const answer: FwaiConfirmCards["Service"]["answer"] = Effect.fn("FwaiConfirmCards.answer")(
    function* (caller, input) {
      // Only the owner answers: a collaborator's session never reaches here (ThreadAccessPolicy),
      // and is refused again in case a new route lets it.
      if (isCollaboratorPrincipal(caller.principal)) return yield* notOwner();
      const entry = entries.get(input.cardId);
      if (entry === undefined) {
        return yield* gone();
      }
      const decision = input.decision === "deny" ? "denied" : "approved";
      if (entry.standing !== undefined) return yield* answerStanding(entry, decision);
      // Kept for a retry only when no call is waiting to take it now.
      const taken = yield* settle(input.cardId, decision, {
        keep: entry.waiters === 0,
        reason: "answered",
      });
      if (!taken) return yield* gone();
      const deliveryId = entry.card.deliveryId;
      if (input.decision !== "approve_for_run" || deliveryId === undefined) return;
      const tools = runGrants.get(deliveryId) ?? new Set<string>();
      tools.add(entry.card.tool);
      runGrants.set(deliveryId, tools);
      // The same tool's other cards in this request are covered by the same answer.
      for (const other of entries.values()) {
        if (other.card.deliveryId !== deliveryId || other.card.tool !== entry.card.tool) continue;
        yield* settle(other.card.cardId, "approved", {
          keep: other.waiters === 0,
          reason: "answered",
        });
      }
    },
  );

  const withdraw: FwaiConfirmCards["Service"]["withdraw"] = (cardId) =>
    settle(cardId, "denied", { keep: false, reason: "withdrawn" }).pipe(Effect.asVoid);

  /** Withdraws the matching cards, and the answers kept for their calls' retries. */
  const withdrawWhere = (
    matches: (card: Pick<FwaiConfirmCard, "threadId" | "deliveryId">) => boolean,
  ) =>
    Effect.suspend(() => {
      for (const [key, kept] of decisions) if (matches(kept)) decisions.delete(key);
      return Effect.forEach(
        [...entries.values()].filter((entry) => matches(entry.card)),
        (entry) => withdraw(entry.card.cardId),
        { discard: true },
      );
    });

  const changes: FwaiConfirmCards["Service"]["changes"] = Stream.unwrap(
    Effect.gen(function* () {
      const subscription = yield* PubSub.subscribe(snapshots);
      const now = yield* Ref.get(cards);
      return Stream.concat(Stream.make({ cards: now }), Stream.fromSubscription(subscription));
    }),
  );

  const subscribe: FwaiConfirmCards["Service"]["subscribe"] = (caller) =>
    isCollaboratorPrincipal(caller.principal) ? Stream.fail(notOwner()) : changes;

  return FwaiConfirmCards.of({
    confirm,
    openStanding,
    release,
    answer,
    subscribe,
    withdraw,
    withdrawByDelivery: Effect.fn("FwaiConfirmCards.withdrawByDelivery")((deliveryId: string) =>
      Effect.suspend(() => {
        runGrants.delete(deliveryId);
        return withdrawWhere((card) => card.deliveryId === deliveryId);
      }),
    ),
    withdrawByThread: Effect.fn("FwaiConfirmCards.withdrawByThread")((threadId: ThreadId) =>
      withdrawWhere((card) => card.threadId === threadId),
    ),
    pending: Ref.get(cards),
    endOf: Effect.fn("FwaiConfirmCards.endOf")((cardId: string) =>
      Effect.sync(() => ends.get(cardId) ?? null),
    ),
    changes,
    waits: Stream.fromPubSub(waitEvents),
  });
});

export const layer = Layer.effect(FwaiConfirmCards, make);
