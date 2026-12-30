import type { ChatBot, ChatBotEnvelope } from "@t3tools/contracts";
import {
  ChatBotBotMessage,
  ChatBotBotStatusMessage,
  ChatBotCloseMessage,
  ChatBotDeliveryEndedMessage,
  ChatBotDeliveryMessage,
  ChatBotDeliveryPostedMessage,
  ChatBotDeliveryStateMessage,
  ChatBotProgressMessage,
  ChatBotReplyMessage,
  ChatBotReportMessage,
  ChatBotScheduleFireMessage,
  ChatBotScheduleFireResultMessage,
  ChatBotScheduleMirrorMessage,
  ChatBotScheduleStateMessage,
  type ChatBotDeliveryStateBody,
  type ChatBotFireOutcome,
  type ChatBotProgressBody,
  type ChatBotScheduleFireBody,
  type ChatBotScheduleFireResultBody,
  type ChatBotScheduleMirrorBody,
  RelayMessageRefusal,
  type RelayMessageTypeDefinition,
} from "@t3tools/contracts/fwai/relayApi";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import * as Stream from "effect/Stream";

import * as RelayMessageTypes from "../fwai/relayMessages/RelayMessageTypes.ts";
import {
  DELETED_MIRROR,
  makeChatBotChannelRows,
  type ChatBotSendKind,
} from "./chatBotChannelRows.ts";
import { UNFINISHED_STATES } from "./ChatBotStore.ts";
import * as ChatBotTopicStore from "./ChatBotTopicStore.ts";

// fwai: group AIs and group tasks on the message channel, this computer's side. The channel's
// callbacks run in its transaction: they write rows, settle what waits in memory and queue work.
// The service and the schedules act after the commit; nothing here forks or calls out.

export const CHAT_BOT_FIRE_TTL_SECONDS = 120;
export const CHAT_BOT_WEBHOOK_FIRE_TTL_SECONDS = 86_400;
/** A one-time task's fire, held this long for its answer (its TTL and some slack). */
export const CHAT_BOT_FIRE_WAIT_MS = 150_000;
/** A fired one-time task's delivery, waited for this long (the relay keeps it a day). */
export const CHAT_BOT_FIRED_DELIVERY_WAIT_MS = 25 * 60 * 60 * 1000;
/** A delivery the relay ended before it arrived is refused this long. */
const TOMBSTONE_MS = 24 * 60 * 60 * 1000;
const FALLBACK_FLAG = "fallback";

/** A fire's answer, for the one-time task run that waits on it. */
export type ChatBotFireVerdict =
  | { readonly _tag: "Result"; readonly body: ChatBotScheduleFireResultBody }
  | { readonly _tag: "Refused"; readonly code: string }
  | { readonly _tag: "Unsupported" };

/** What the service does after a callback's commit. */
export type ChatBotServiceJob =
  /** The relay has no channel for it: done the old way. */
  | { readonly _tag: "Unsupported"; readonly type: string; readonly body: unknown }
  /** The relay sent group AI messages while this computer used the old path: report again. */
  | { readonly _tag: "Probe" }
  | {
      readonly _tag: "Bot";
      readonly botId: string;
      readonly before: ChatBot | undefined;
      readonly after: ChatBot | null;
    };

/** What the schedules do after a callback's commit. */
export type ChatBotScheduleJob =
  | { readonly _tag: "Unsupported"; readonly type: string; readonly body: unknown }
  | {
      readonly _tag: "Paused";
      readonly taskId: string;
      readonly reason: NonNullable<ChatBotScheduleFireResultBody["reason"]>;
    }
  | { readonly _tag: "BotGone"; readonly botId: string }
  /** The group has a task this computer no longer has. */
  | {
      readonly _tag: "Orphan";
      readonly botId: string;
      readonly scheduleId: string;
      readonly updatedAt: string;
    }
  | { readonly _tag: "Notify" };

export const chatBotDeliveryChange = (deliveryId: string) => `delivery:${deliveryId}`;
export const chatBotTaskChange = (taskId: string) => `task:${taskId}`;
export const chatBotFireWaiterKey = (botId: string, scheduleId: string, fireKey: string) =>
  `${botId}\u0000${scheduleId}\u0000${fireKey}`;

/** Why the relay would not run a group task, as its owner reads it. */
export const pausedReasonText = (
  reason: NonNullable<ChatBotScheduleFireResultBody["reason"]>,
): string => {
  switch (reason) {
    case "creator_unavailable":
      return "Turned off: the member who made this task can no longer wake this AI.";
    case "disabled":
      return "Turned off in the group.";
    case "schedules_off":
      return "Not run: scheduled tasks from the group are turned off for this AI.";
    case "bot_inactive":
      return "Not run: this AI is not active in the group.";
    case "awaiting_confirmation":
      return "Not run: waiting for a group owner or admin to confirm it.";
  }
};

/** Shared between the channel's callbacks and the service and schedules that act on them. */
export class ChatBotChannelSignals extends Context.Service<
  ChatBotChannelSignals,
  {
    /** Keys of what changed (`chatBotDeliveryChange`, `chatBotTaskChange`), for waiters. */
    readonly changed: PubSub.PubSub<string>;
    readonly wake: Effect.Effect<void>;
    readonly wakes: Stream.Stream<void>;
    /** Group tasks look again: a fire, mirror or task delivery changed. */
    readonly taskWake: Effect.Effect<void>;
    readonly taskWakes: Stream.Stream<void>;
    /** The relay has no channel for group AIs: everything takes the old path until re-probed. */
    readonly fallback: Ref.Ref<boolean>;
    readonly fireWaiters: Map<string, Deferred.Deferred<ChatBotFireVerdict>>;
    readonly serviceJobs: Queue.Queue<ChatBotServiceJob>;
    readonly scheduleJobs: Queue.Queue<ChatBotScheduleJob>;
  }
>()("t3/chatBot/ChatBotChannel/ChatBotChannelSignals") {
  static readonly layer = Layer.effect(
    ChatBotChannelSignals,
    Effect.gen(function* () {
      const wakes = yield* PubSub.sliding<void>(1);
      const taskWakes = yield* PubSub.sliding<void>(1);
      return ChatBotChannelSignals.of({
        changed: yield* PubSub.unbounded<string>(),
        wake: PubSub.publish(wakes, undefined).pipe(Effect.asVoid),
        wakes: Stream.fromPubSub(wakes),
        taskWake: PubSub.publish(taskWakes, undefined).pipe(Effect.asVoid),
        taskWakes: Stream.fromPubSub(taskWakes),
        fallback: yield* Ref.make(false),
        fireWaiters: new Map(),
        serviceJobs: yield* Queue.unbounded<ChatBotServiceJob>(),
        scheduleJobs: yield* Queue.unbounded<ChatBotScheduleJob>(),
      });
    }),
  );
}

export interface ChatBotChannelDeps {
  readonly sql: SqlClient.SqlClient;
  readonly signals: ChatBotChannelSignals["Service"];
  readonly topics: ChatBotTopicStore.ChatBotTopicStore["Service"];
}

type CallbackError = RelayMessageTypes.DesktopMessageCallbackError;

const isWebhookFire = (body: ChatBotScheduleFireBody) => body.queue === true;

/**
 * In the transaction that knows nothing will answer what waits on the channel: every delivery's
 * send and task mirror still waiting (`orphaned`: only those whose message left the outbox) is
 * answered with `code`, so its waiter acts on it.
 */
const forgetWaiting = Effect.fn("ChatBotChannel.forgetWaiting")(function* (
  deps: Pick<ChatBotChannelDeps, "sql" | "signals">,
  code: string,
  scope: "all" | "orphaned",
) {
  const rows = makeChatBotChannelRows(deps.sql);
  const at = yield* Clock.currentTimeMillis;
  const sends =
    scope === "all" ? rows.sends.refuseAllPending(code, at) : rows.sends.refuseOrphaned(code, at);
  for (const deliveryId of yield* sends) {
    yield* PubSub.publish(deps.signals.changed, chatBotDeliveryChange(deliveryId));
  }
  const mirrors = scope === "all" ? rows.schedules.forgetPending : rows.schedules.forgetOrphaned;
  for (const taskId of yield* mirrors) {
    yield* PubSub.publish(deps.signals.changed, chatBotTaskChange(taskId));
  }
  // One-time fires waiting on an older relay are settled by the old `/fire`.
  if (code === RelayMessageRefusal.unsupported) {
    for (const waiter of deps.signals.fireWaiters.values()) {
      yield* Deferred.succeed(waiter, { _tag: "Unsupported" });
    }
  }
});

/**
 * In the callback's transaction: the old path from now on, until the next probe. What waits on
 * the channel goes the old way too: an older relay never answers a row it already saw.
 */
const fallBack = Effect.fn("ChatBotChannel.fallBack")(function* (
  deps: Pick<ChatBotChannelDeps, "sql" | "signals">,
) {
  yield* makeChatBotChannelRows(deps.sql).flags.set(FALLBACK_FLAG, "1");
  yield* Ref.set(deps.signals.fallback, true);
  yield* forgetWaiting(deps, RelayMessageRefusal.unsupported, "all");
});

/** Every process start, tunnel reconnect and new binding probes the relay again. */
export const clearChatBotFallback = Effect.fn("ChatBotChannel.clearChatBotFallback")(function* (
  deps: Pick<ChatBotChannelDeps, "sql" | "signals">,
) {
  yield* makeChatBotChannelRows(deps.sql).flags.remove(FALLBACK_FLAG);
  yield* Ref.set(deps.signals.fallback, false);
});

/** A `chatBot.report` the relay has not answered yet is still in the outbox. */
export const chatBotReportUnanswered = (sql: SqlClient.SqlClient) =>
  sql<{ readonly one: number }>`SELECT 1 AS one FROM fwai_message_outbox
    WHERE type = ${ChatBotReportMessage.type} LIMIT 1`.pipe(Effect.map((rows) => rows.length > 0));

/**
 * In the caller's transaction: a delivery is kept unless the relay already ended it, whether or
 * not its bot is bound or active here yet (`chatBot.bot` wakes it). True when a group task follows.
 */
export const holdChatBotDelivery = Effect.fn("ChatBotChannel.holdChatBotDelivery")(function* (
  deps: Pick<ChatBotChannelDeps, "sql" | "signals">,
  envelope: ChatBotEnvelope,
) {
  const rows = makeChatBotChannelRows(deps.sql);
  const at = yield* Clock.currentTimeMillis;
  // A one-time task's fire is over once its delivery is here, run or not.
  const released = yield* rows.pendingFires.removeForDelivery(envelope.deliveryId);
  const scheduled = envelope.trigger.kind === "schedule";
  if (yield* rows.tombstones.has(envelope.deliveryId, at)) return released;
  yield* rows.deliveries.hold(envelope, at);
  yield* PubSub.publish(deps.signals.changed, chatBotDeliveryChange(envelope.deliveryId));
  if (envelope.trigger.kind === "schedule") {
    yield* PubSub.publish(deps.signals.changed, chatBotTaskChange(envelope.trigger.scheduleId));
  }
  return released || scheduled;
});

/**
 * Pending one-time fires of other bindings go with that binding's outbox rows. It runs on every
 * first binding read too (a process start), so only what really left the outbox is answered: a
 * same-account restart keeps every waiting send, and the relay's answer to it still lands.
 */
export const chatBotBindingReplaced =
  (deps: Pick<ChatBotChannelDeps, "sql" | "signals">) =>
  (key: string): Effect.Effect<void, SqlError.SqlError> =>
    Effect.gen(function* () {
      const gone = yield* makeChatBotChannelRows(deps.sql).pendingFires.removeOtherBindings(key);
      for (const fire of gone) {
        const waiter = deps.signals.fireWaiters.get(
          chatBotFireWaiterKey(fire.botId, fire.scheduleId, fire.fireKey),
        );
        if (waiter !== undefined) {
          yield* Deferred.succeed(waiter, { _tag: "Refused", code: "binding_changed" });
        }
        yield* PubSub.publish(deps.signals.changed, chatBotTaskChange(fire.scheduleId));
      }
      // Their messages went with the old binding's outbox rows: nothing answers them now.
      yield* forgetWaiting(deps, "binding_changed", "orphaned");
      yield* deps.signals.taskWake;
    });

/** The channel's callbacks for group AIs and group tasks. */
export const chatBotDesktopHandlings = (
  deps: ChatBotChannelDeps,
): ReadonlyArray<RelayMessageTypes.DesktopMessageHandling<unknown>> => {
  const rows = makeChatBotChannelRows(deps.sql);
  const now = Clock.currentTimeMillis;
  const changed = (key: string) => PubSub.publish(deps.signals.changed, key).pipe(Effect.asVoid);
  /** A group AI message from the relay: it has the channel again, as the report after commit asks. */
  const received = Effect.fn("ChatBotChannel.received")(function* (
    effect: Effect.Effect<void, CallbackError>,
  ) {
    if (yield* Ref.get(deps.signals.fallback)) {
      yield* clearChatBotFallback(deps);
      yield* Queue.offer(deps.signals.serviceJobs, { _tag: "Probe" });
    }
    yield* effect;
  });
  const callback = <A>(effect: Effect.Effect<A, CallbackError>) =>
    effect.pipe(Effect.andThen(deps.signals.wake));
  /** A callback whose change group tasks follow too. */
  const taskCallback = <A>(effect: Effect.Effect<A, CallbackError>) =>
    callback(effect).pipe(Effect.andThen(deps.signals.taskWake));
  /** A callback group tasks follow only when it says it touched one. */
  const maybeTaskCallback = (effect: Effect.Effect<boolean, CallbackError>) =>
    effect.pipe(
      Effect.tap((touched) => (touched ? deps.signals.taskWake : Effect.void)),
      Effect.andThen(deps.signals.wake),
    );

  /** The relay's answer to a delivery's send; false when it is about one replaced since. */
  const answer = Effect.fn("ChatBotChannel.answer")(function* (
    deliveryId: string,
    kind: ChatBotSendKind,
    messageId: string,
    code: string | null,
  ) {
    const matched = yield* rows.sends.answer({
      deliveryId,
      kind,
      messageId,
      state: code === null ? "accepted" : "refused",
      code,
      at: yield* now,
    });
    if (matched) yield* changed(chatBotDeliveryChange(deliveryId));
    return matched;
  });

  /** The relay no longer has the delivery open: it stops here, posting nothing more. */
  const ended = Effect.fn("ChatBotChannel.ended")(function* (deliveryId: string) {
    const row = yield* rows.deliveries.get(deliveryId);
    if (row !== undefined && UNFINISHED_STATES.includes(row.state) && row.state !== "stopping") {
      yield* rows.deliveries.setState(deliveryId, "stopping", yield* now);
    }
    yield* changed(chatBotDeliveryChange(deliveryId));
  });

  const unsupportedForService = Effect.fn("ChatBotChannel.unsupportedForService")(function* (
    type: string,
    body: unknown,
  ) {
    yield* fallBack(deps);
    yield* Queue.offer(deps.signals.serviceJobs, { _tag: "Unsupported", type, body });
  });
  const unsupportedForSchedules = Effect.fn("ChatBotChannel.unsupportedForSchedules")(function* (
    type: string,
    body: unknown,
  ) {
    yield* fallBack(deps);
    yield* Queue.offer(deps.signals.scheduleJobs, { _tag: "Unsupported", type, body });
  });

  /** Delivery sends a service fiber waits on: their answers land on their rows. */
  const deliverySend = <A extends { readonly deliveryId: string }>(
    kind: Exclude<ChatBotSendKind, "running">,
    definition: RelayMessageTypeDefinition<A>,
  ) =>
    RelayMessageTypes.handling({
      definition,
      onAccepted: (message) =>
        (kind === "progress" ? callback : taskCallback)(
          Effect.gen(function* () {
            const body = message.body as { readonly deliveryId: string; readonly body?: unknown };
            if (!(yield* answer(body.deliveryId, kind, message.id, null))) return;
            const at = yield* now;
            const row = yield* rows.deliveries.get(body.deliveryId);
            if (row === undefined) return;
            // Its line joins the topic now, while its text is known; `deliveryPosted` adds its seq.
            if (typeof body.body === "string") {
              yield* deps.topics.noteReply(
                body.deliveryId,
                null,
                ChatBotTopicStore.topicLine(row.envelope?.bot.name ?? "AI", body.body),
              );
            }
            if (kind === "progress") {
              const progress = message.body as ChatBotProgressBody;
              if (!row.progressRounds.includes(progress.round)) {
                yield* rows.deliveries.addProgressRound(
                  body.deliveryId,
                  [...row.progressRounds, progress.round],
                  at,
                );
              }
              if ((progress.attachmentIds ?? []).length > 0) {
                yield* rows.deliveries.clearAttachments(body.deliveryId);
              }
              return;
            }
            // The relay posted the reply, or closed it on its last progress: it is done, also when
            // this computer cancelled or failed it meanwhile (the relay refuses either once it
            // ended it).
            if (
              UNFINISHED_STATES.includes(row.state) ||
              row.state === "cancelled" ||
              row.state === "failed"
            ) {
              yield* rows.deliveries.setState(body.deliveryId, "done", at);
            }
            yield* rows.deliveries.clearAttachments(body.deliveryId);
          }),
        ),
      onRefused: (message, code) =>
        callback(
          Effect.gen(function* () {
            const body = message.body as { readonly deliveryId: string };
            if (!(yield* answer(body.deliveryId, kind, message.id, code))) return;
            if (code === RelayMessageRefusal.unsupported) yield* fallBack(deps);
          }),
        ),
    });

  /** A one-time (or timed) task's fire answered: what it held is let go or kept for its delivery. */
  const settleFire = Effect.fn("ChatBotChannel.settleFire")(function* (
    result: ChatBotScheduleFireResultBody,
    at: number,
  ) {
    const { botId, scheduleId, fireKey } = result;
    if (result.outcome !== "fired" || result.deliveryId === undefined) {
      yield* rows.pendingFires.remove(botId, scheduleId, fireKey);
      return;
    }
    const arrived = (yield* rows.deliveries.get(result.deliveryId)) !== undefined;
    if (arrived || (yield* rows.tombstones.has(result.deliveryId, at))) {
      yield* rows.pendingFires.remove(botId, scheduleId, fireKey);
      return;
    }
    yield* rows.pendingFires.awaitDelivery({
      botId,
      scheduleId,
      fireKey,
      deliveryId: result.deliveryId,
      expiresAt: at + CHAT_BOT_FIRED_DELIVERY_WAIT_MS,
    });
  });

  /**
   * The answer to a fire whose run stopped waiting (the computer was away meanwhile): `fired`
   * means that run did run, and a one-time task stays for its delivery as usual.
   */
  const firedLate = Effect.fn("ChatBotChannel.firedLate")(function* (
    result: ChatBotScheduleFireResultBody,
    at: number,
  ) {
    if (
      result.outcome === "fired" &&
      result.deliveryId !== undefined &&
      (yield* rows.recordFiredLate(result.scheduleId))
    ) {
      yield* Queue.offer(deps.signals.scheduleJobs, { _tag: "Notify" });
    }
    yield* settleFire(result, at);
  });

  const webhookResult = Effect.fn("ChatBotChannel.webhookResult")(function* (
    result: ChatBotScheduleFireResultBody,
  ) {
    const { scheduleId, fireKey } = result;
    const outcome: ChatBotFireOutcome = result.outcome;
    if (outcome === "fired" || outcome === "accepted") {
      yield* rows.webhook.markSent(scheduleId, fireKey);
      return;
    }
    if (outcome === "skipped") {
      const event = yield* rows.webhook.byRelayKey(scheduleId, fireKey);
      if (event !== undefined && (yield* rows.webhook.removeOne(event.seq))) {
        yield* dropped(
          scheduleId,
          "Skipped: its previous run has not finished, or the group's limit was reached.",
        );
      }
      return;
    }
    const reason =
      outcome === "deleted"
        ? "The group deleted this task."
        : pausedReasonText(result.reason ?? "bot_inactive");
    if ((yield* rows.webhook.dropUnstarted(scheduleId)) > 0) yield* dropped(scheduleId, reason);
  });

  const webhookRefused = Effect.fn("ChatBotChannel.webhookRefused")(function* (
    type: string,
    body: ChatBotScheduleFireBody,
    code: string,
  ) {
    if (code === RelayMessageRefusal.unsupported) {
      yield* rows.webhook.resend(body.scheduleId, body.fireKey);
      return yield* unsupportedForSchedules(type, body);
    }
    if (code === "chat_bot_not_found") {
      const task = yield* rows.tasks.get(body.scheduleId);
      if (task !== undefined && task.mirror_json !== null) {
        yield* rows.schedules.patch(body.scheduleId, { deletedByGroup: true });
        if ((yield* rows.webhook.dropUnstarted(body.scheduleId)) > 0) {
          yield* dropped(body.scheduleId, "The group deleted this task.");
        }
      } else {
        // The group has not seen it yet: offered again, then sent again.
        yield* rows.webhook.resend(body.scheduleId, body.fireKey);
      }
      return;
    }
    const event = yield* rows.webhook.byRelayKey(body.scheduleId, body.fireKey);
    if (event !== undefined && (yield* rows.webhook.removeOne(event.seq))) {
      yield* dropped(
        body.scheduleId,
        code === RelayMessageRefusal.expired
          ? "fwai Connect did not take this request in time."
          : `fwai Connect refused this group task (${code}).`,
      );
    }
  });

  const dropped = Effect.fn("ChatBotChannel.dropped")(function* (taskId: string, reason: string) {
    if (yield* rows.recordDropped(taskId, reason)) {
      yield* Queue.offer(deps.signals.scheduleJobs, { _tag: "Notify" });
    }
  });
  const handlings: ReadonlyArray<RelayMessageTypes.DesktopMessageHandling<unknown>> = [
    RelayMessageTypes.handling({
      definition: ChatBotDeliveryMessage,
      handle: (delivery) => maybeTaskCallback(holdChatBotDelivery(deps, delivery.body.envelope)),
    }),
    RelayMessageTypes.handling({
      definition: ChatBotDeliveryEndedMessage,
      handle: (delivery) =>
        maybeTaskCallback(
          Effect.gen(function* () {
            const { deliveryId } = delivery.body;
            const at = yield* now;
            const released = yield* rows.pendingFires.removeForDelivery(deliveryId);
            const row = yield* rows.deliveries.get(deliveryId);
            if (row === undefined) {
              // Ahead of its delivery: that one must not run when it comes.
              yield* rows.tombstones.add(deliveryId, at + TOMBSTONE_MS);
              return released;
            }
            yield* ended(deliveryId);
            return released || row.envelope?.trigger.kind === "schedule";
          }),
        ),
    }),
    RelayMessageTypes.handling({
      definition: ChatBotDeliveryPostedMessage,
      handle: (delivery) =>
        callback(
          Effect.gen(function* () {
            const { deliveryId, kind, round, seq } = delivery.body;
            const send = yield* rows.sends.get(deliveryId, kind === "reply" ? "reply" : "progress");
            const same = send !== undefined && (kind === "reply" || send.body.round === round);
            if (same) yield* rows.sends.setSeq(deliveryId, send.kind, seq);
            // A reply to it continues its topic, whichever round it was and whenever this comes;
            // its line was noted when the relay took it.
            yield* rows.topicMessage(deliveryId, seq);
          }),
        ),
    }),
    RelayMessageTypes.handling({
      definition: ChatBotBotMessage,
      handle: (delivery) =>
        taskCallback(
          Effect.gen(function* () {
            const { botId, bot } = delivery.body;
            const before = yield* rows.bots.get(botId);
            if (bot === null) yield* rows.bots.remove(botId);
            else yield* rows.bots.put(bot);
            yield* Queue.offer(deps.signals.serviceJobs, {
              _tag: "Bot",
              botId,
              before,
              after: bot,
            });
            if (bot === null || bot.status === "removed") {
              yield* Queue.offer(deps.signals.scheduleJobs, { _tag: "BotGone", botId });
            }
          }),
        ),
    }),
    RelayMessageTypes.handling({
      definition: ChatBotScheduleStateMessage,
      handle: (delivery) =>
        taskCallback(
          Effect.gen(function* () {
            const { botId, scheduleId, schedule } = delivery.body;
            const task = yield* rows.tasks.get(scheduleId);
            if (task === undefined || task.bot_id !== botId) {
              // A mirror of a task this computer no longer has: dropped there after the commit.
              if (schedule !== null) {
                yield* Queue.offer(deps.signals.scheduleJobs, {
                  _tag: "Orphan",
                  botId,
                  scheduleId,
                  updatedAt: schedule.updatedAt,
                });
              }
              return;
            }
            if (schedule === null) {
              // Deleted in the group, or its creator left; one it never took is offered again.
              if (task.mirror_json !== null) {
                yield* rows.schedules.patch(scheduleId, { deletedByGroup: true });
              }
            } else {
              yield* rows.schedules.patch(scheduleId, {
                baseUpdatedAt: schedule.updatedAt,
                // An older relay sends no confirmation at all: nothing waits there.
                confirmed: schedule.confirmedAt !== null,
                awaitingState: false,
              });
              const relayEnabled = task.relay_enabled === null ? null : task.relay_enabled === 1;
              if (relayEnabled !== schedule.enabled) {
                yield* rows.tasks.setRelayEnabled(scheduleId, schedule.enabled);
                yield* rows.schedules.patch(scheduleId, { followEnabled: schedule.enabled });
                if (!schedule.enabled && (yield* rows.webhook.dropUnstarted(scheduleId)) > 0) {
                  yield* rows.recordDropped(scheduleId, "Turned off in the group.");
                  yield* Queue.offer(deps.signals.scheduleJobs, { _tag: "Notify" });
                }
              }
            }
            yield* changed(chatBotTaskChange(scheduleId));
          }),
        ),
    }),
    RelayMessageTypes.handling({
      definition: ChatBotScheduleFireResultMessage,
      handle: (delivery) =>
        taskCallback(
          Effect.gen(function* () {
            const result = delivery.body;
            const at = yield* now;
            const fire = yield* rows.pendingFires.get(
              result.botId,
              result.scheduleId,
              result.fireKey,
            );
            const waiter = deps.signals.fireWaiters.get(
              chatBotFireWaiterKey(result.botId, result.scheduleId, result.fireKey),
            );
            if (result.outcome === "deleted") {
              yield* rows.schedules.patch(result.scheduleId, { deletedByGroup: true });
            }
            if (result.outcome === "paused" && result.reason !== undefined) {
              yield* Queue.offer(deps.signals.scheduleJobs, {
                _tag: "Paused",
                taskId: result.scheduleId,
                reason: result.reason,
              });
            }
            if (fire?.state === "unanswered") {
              yield* firedLate(result, at);
            } else if (fire !== undefined || waiter !== undefined) {
              yield* settleFire(result, at);
              if (waiter !== undefined)
                yield* Deferred.succeed(waiter, { _tag: "Result", body: result });
            } else {
              yield* webhookResult(result);
            }
            yield* changed(chatBotTaskChange(result.scheduleId));
          }),
        ),
    }),
    RelayMessageTypes.handling({
      definition: ChatBotDeliveryStateMessage,
      onAccepted: (message) =>
        callback(
          Effect.gen(function* () {
            const body = message.body as ChatBotDeliveryStateBody;
            if (body.state === "running") {
              yield* answer(body.deliveryId, "running", message.id, null);
            }
          }),
        ),
      onRefused: (message, code) =>
        callback(
          Effect.gen(function* () {
            const body = message.body as ChatBotDeliveryStateBody;
            // The `running` a delivery waits on before its model starts: it decides there.
            if (
              body.state === "running" &&
              (yield* answer(body.deliveryId, "running", message.id, code))
            ) {
              if (code === RelayMessageRefusal.unsupported) yield* fallBack(deps);
              return;
            }
            if (code === RelayMessageRefusal.unsupported) {
              return yield* unsupportedForService(message.type, body);
            }
            if (body.state !== "failed") yield* ended(body.deliveryId);
          }),
        ),
    }),
    deliverySend("progress", ChatBotProgressMessage),
    deliverySend("reply", ChatBotReplyMessage),
    deliverySend("close", ChatBotCloseMessage),
    RelayMessageTypes.handling({
      definition: ChatBotBotStatusMessage,
      onRefused: (message, code) =>
        callback(
          code === RelayMessageRefusal.unsupported
            ? unsupportedForService(message.type, message.body)
            : Effect.void,
        ),
    }),
    RelayMessageTypes.handling({
      definition: ChatBotReportMessage,
      onRefused: (message, code) =>
        callback(
          code === RelayMessageRefusal.unsupported
            ? unsupportedForService(message.type, message.body)
            : Effect.void,
        ),
    }),
    RelayMessageTypes.handling({
      definition: ChatBotScheduleMirrorMessage,
      onAccepted: (message) =>
        taskCallback(
          Effect.gen(function* () {
            const body = message.body as ChatBotScheduleMirrorBody;
            const state = yield* rows.schedules.get(body.scheduleId);
            if (
              state === undefined ||
              state.pendingKey === null ||
              (state.pendingMessageId !== null && state.pendingMessageId !== message.id)
            ) {
              return;
            }
            if (state.pendingKey === DELETED_MIRROR) {
              yield* rows.tasks.unbind(body.scheduleId);
            } else {
              yield* rows.tasks.mirrored(
                body.scheduleId,
                state.pendingKey,
                body.upsert?.enabled ?? true,
              );
              yield* rows.schedules.patch(body.scheduleId, {
                pendingKey: null,
                pendingMessageId: null,
                refusedKey: null,
              });
            }
            yield* changed(chatBotTaskChange(body.scheduleId));
          }),
        ),
      onRefused: (message, code) =>
        taskCallback(
          Effect.gen(function* () {
            const body = message.body as ChatBotScheduleMirrorBody;
            const state = yield* rows.schedules.get(body.scheduleId);
            if (
              state === undefined ||
              state.pendingKey === null ||
              (state.pendingMessageId !== null && state.pendingMessageId !== message.id)
            ) {
              return;
            }
            const deleting = state.pendingKey === DELETED_MIRROR;
            yield* rows.schedules.patch(body.scheduleId, {
              pendingKey: null,
              pendingMessageId: null,
            });
            if (code === RelayMessageRefusal.unsupported) {
              yield* unsupportedForSchedules(message.type, body);
            } else if (deleting || code === "gone") {
              // Gone from the group: it goes here too.
              if (deleting) yield* rows.tasks.unbind(body.scheduleId);
              else yield* rows.schedules.patch(body.scheduleId, { deletedByGroup: true });
            } else if (code === "stale") {
              // The group's version follows, unless it came already: the next mirror is made on it.
              if ((body.base?.updatedAt ?? null) === state.baseUpdatedAt) {
                yield* rows.schedules.patch(body.scheduleId, { awaitingState: true });
              }
            } else {
              const task = yield* rows.tasks.get(body.scheduleId);
              yield* rows.schedules.patch(body.scheduleId, {
                refusedKey: state.pendingKey,
                // A task the relay never took is not kept.
                ...(task?.mirror_json === null ? { deletedByGroup: true } : {}),
              });
            }
            yield* changed(chatBotTaskChange(body.scheduleId));
          }),
        ),
    }),
    RelayMessageTypes.handling({
      definition: ChatBotScheduleFireMessage,
      onRefused: (message, code) =>
        taskCallback(
          Effect.gen(function* () {
            const body = message.body as ChatBotScheduleFireBody;
            if (isWebhookFire(body)) {
              yield* webhookRefused(message.type, body, code);
            } else {
              const waiter = deps.signals.fireWaiters.get(
                chatBotFireWaiterKey(body.botId, body.scheduleId, body.fireKey),
              );
              if (code === RelayMessageRefusal.unsupported) {
                // Settled by the old `/fire`, which also removes what it held.
                yield* fallBack(deps);
                if (waiter !== undefined) yield* Deferred.succeed(waiter, { _tag: "Unsupported" });
                else
                  yield* Queue.offer(deps.signals.scheduleJobs, {
                    _tag: "Unsupported",
                    type: message.type,
                    body,
                  });
              } else {
                yield* rows.pendingFires.remove(body.botId, body.scheduleId, body.fireKey);
                if (waiter !== undefined)
                  yield* Deferred.succeed(waiter, { _tag: "Refused", code });
                else if (code === "chat_bot_not_found") {
                  const task = yield* rows.tasks.get(body.scheduleId);
                  if (task !== undefined && task.mirror_json !== null) {
                    yield* rows.schedules.patch(body.scheduleId, { deletedByGroup: true });
                  }
                }
              }
            }
            yield* changed(chatBotTaskChange(body.scheduleId));
          }),
        ),
    }),
  ];
  return handlings.map(({ handle, ...rest }) =>
    handle === undefined ? rest : { ...rest, handle: (delivery) => received(handle(delivery)) },
  );
};
