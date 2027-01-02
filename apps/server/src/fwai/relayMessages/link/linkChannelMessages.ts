import type { LinkThreadRef } from "@t3tools/contracts";
import {
  LINK_MESSAGE_TYPE_PREFIX,
  LINK_MESSAGE_TYPES,
  LinkActivityMessage,
  LinkAnswerMessage,
  LinkCancelMessage,
  LinkMembershipMessage,
  LinkResultMessage,
  LinkStatusMessage,
  LinkTaskMessage,
  LinkViewMessage,
  linkTaskKey,
  RelayMessageRefusal,
  type LinkAnswerBody,
  type LinkAnswerCode,
  type LinkMembershipBody,
  type LinkTaskBody,
  type RelayUndeliveredBody,
} from "@t3tools/contracts/fwai/relayApi";
import type { RelayLinkReceipt } from "@t3tools/contracts/relay";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

import {
  DesktopMessageHandlerError,
  handling,
  type DesktopDelivery,
  type DesktopFailedDelivery,
  type DesktopMessageCallbackError,
  type DesktopMessageHandling,
  type DesktopSentMessage,
} from "../RelayMessageTypes.ts";
import type { DesktopFeatureMessages } from "../undelivered.ts";
import type {
  LinkChannelEvent,
  LinkInboundHandlers,
  LinkInboundInfo,
  LinkInboundService,
  LinkOutgoing,
} from "./LinkChannelPort.ts";
import {
  LinkOwnWrite,
  type LinkChannelStateService,
  type LinkTaskOutcome,
} from "./LinkChannelState.ts";
import {
  deliveryOf,
  legacyEnvelopes,
  vouchedSender,
  type Addressed,
  type LinkOutgoingTask,
} from "./linkChannelWire.ts";
import { makeLinkPendingMarkers } from "./linkPendingMarkers.ts";
import { makeLinkResultMarks } from "./linkResultMarks.ts";

// fwai: the link types on the channel. Every delivery is a `run`: outside any transaction, so it
// may reach LinkService (through `LinkInbound`) and the orchestrator behind it. The callbacks that
// run inside the channel's transaction (`onRefused`, `onFailed`, `relay.undelivered`) never do:
// they leave their work to `afterCommit`, which a rollback drops.

const decodeTask = Schema.decodeUnknownOption(LinkTaskMessage.body);
const decoders = new Map<string, (body: unknown) => Option.Option<unknown>>(
  LINK_MESSAGE_TYPES.map((definition) => [
    definition.type,
    Schema.decodeUnknownOption(definition.body as Schema.Codec<unknown, unknown>),
  ]),
);

/** A `link.task` stored longer than this is not started (rule N2), unless it already runs here. */
const LINK_TASK_START_LIMIT_MS = 10_000;

const sameRef = (left: LinkThreadRef, right: LinkThreadRef) =>
  left.environmentId === right.environmentId && left.threadId === right.threadId;

const retry = (cause: unknown) => new DesktopMessageHandlerError({ cause });

/** A relay refusal of a task, as the requester's answer code. */
const refusalAnswerCode = (code: string): LinkAnswerCode => {
  switch (code) {
    case RelayMessageRefusal.expired:
      return "expired";
    case RelayMessageRefusal.denied:
      return "not_authorized";
    case RelayMessageRefusal.invalid:
      return "invalid";
    case "rate_limited":
      return "rate_limited";
    default:
      return "unavailable";
  }
};

const withoutStamp = <A extends { readonly relay?: unknown }>(body: A): Omit<A, "relay"> => {
  const { relay: _relay, ...rest } = body;
  return rest;
};

export const makeLinkDesktopMessages = (deps: {
  readonly sql: SqlClient.SqlClient;
  readonly state: LinkChannelStateService;
  readonly inbound: LinkInboundService;
  /** Inside the refusal's transaction, before a leave's row goes (`LinkOlderLeaves`). */
  readonly keepOlderLeaves: Effect.Effect<void, DesktopMessageHandlerError>;
}): DesktopFeatureMessages & { readonly resume: Effect.Effect<void, unknown> } => {
  const { sql, state, inbound, keepOlderLeaves } = deps;
  const markers = makeLinkPendingMarkers(sql);
  const resultMarks = makeLinkResultMarks(sql);

  const publish = (event: LinkChannelEvent) =>
    PubSub.publish(state.events, event).pipe(Effect.asVoid);

  /** Hands a conclusion to the waiting `sendTask`, if one still waits. */
  const resolveWaiter = (taskId: string, outcome: Exclude<LinkTaskOutcome, null>) =>
    Effect.sync(() => {
      const waiter = state.waiters.get(taskId);
      return waiter !== undefined && Deferred.doneUnsafe(waiter.outcome, Effect.succeed(outcome));
    });

  /**
   * The task's answer: to its waiter, else as a late answer. The marker goes (N1), except after a
   * late refusal: an event can be missed, so the deadline still ends that task until LinkService
   * clears it.
   */
  const concludeTask = Effect.fn("LinkChannel.concludeTask")(function* (
    taskId: string,
    outcome: LinkTaskAnswer | { readonly refused: string },
    late: LinkTaskAnswer,
  ) {
    if (yield* resolveWaiter(taskId, outcome)) return yield* markers.remove(taskId);
    yield* publish({ _tag: "LateAnswer", answer: late });
    if (late.accepted) yield* markers.remove(taskId);
  });

  /**
   * The old path for a task nobody waits for any more: its envelope into `link_outbox`. The
   * marker says so first, so the deadline leaves it alone and a restart finishes the move.
   */
  const moveTaskToLegacy = Effect.fn("LinkChannel.moveTaskToLegacy")(function* (taskId: string) {
    const marker = yield* markers.get(taskId);
    if (marker === null) return;
    if (marker.legacy !== true) yield* markers.put(taskId, { ...marker, legacy: true });
    const handlers = yield* state.bound;
    yield* handlers.sendLegacy(marker.envelope);
    yield* markers.remove(taskId);
  });

  /** Moves a restart cut short. */
  const resumeMoves = Effect.fn("LinkChannel.resumeMoves")(function* () {
    for (const { taskId, marker } of yield* markers.list()) {
      if (marker?.legacy === true) yield* moveTaskToLegacy(taskId);
    }
  });

  /** After commit: the relay will not take or deliver the task. */
  const taskRefused = Effect.fn("LinkChannel.taskRefused")(function* (
    task: Addressed & { readonly taskId: string },
    code: string,
  ) {
    if (code === RelayMessageRefusal.unsupported) {
      // A caller still waiting sends it the old way itself. Told before anything yields, so its
      // wait cannot end in between and leave the task on no path.
      if (yield* resolveWaiter(task.taskId, "unsupported")) {
        return yield* markers.remove(task.taskId);
      }
      return yield* moveTaskToLegacy(task.taskId);
    }
    yield* concludeTask(
      task.taskId,
      { refused: code },
      {
        linkId: task.linkId,
        sender: task.target,
        target: task.sender,
        taskId: task.taskId as LinkTaskAnswer["taskId"],
        accepted: false,
        code: refusalAnswerCode(code),
        message: `fwai Connect did not deliver the task (${code}).`,
      },
    );
  });

  const afterCommit = <E>(job: Effect.Effect<void, E>) =>
    sql.afterCommit(
      state.later(
        job.pipe(
          Effect.catchCause((cause) => Effect.logWarning("A link channel job failed", { cause })),
        ),
      ),
    );

  /** Who sent it, as the relay vouches for it; null drops the delivery. Fails until attached. */
  const vouched = Effect.fn("LinkChannel.vouched")(function* (
    from: DesktopDelivery<unknown>["from"],
    body: Addressed,
  ) {
    const attachment = yield* state.attachment;
    if (attachment === null) return yield* retry("The link channel is not attached yet");
    const account = yield* attachment.account;
    if (account === null) return yield* retry("This environment is not linked");
    const sender = vouchedSender(from, body, account);
    if (sender === null) {
      yield* Effect.logWarning("Dropped a link message whose sender does not match", {
        from,
        sender: body.sender,
      });
    }
    return sender === null ? null : { sender, attachment };
  });

  const handlers = inbound.handlers.pipe(Effect.mapError(retry));

  /** LinkService's receipt; `unavailable` is its internal error, so the channel tries again. */
  const received = (receipt: RelayLinkReceipt) =>
    receipt.code === "unavailable"
      ? Effect.fail(retry(receipt.message ?? "unavailable"))
      : Effect.succeed(receipt);

  const answerOf = (body: Omit<LinkTaskBody, "relay">, receipt: AnswerReceipt) => ({
    type: LinkAnswerMessage.type,
    key: linkTaskKey(body.task.taskId),
    body: {
      linkId: body.linkId,
      sender: body.target,
      target: body.sender,
      taskId: body.task.taskId,
      accepted: receipt.accepted,
      ...(receipt.code === undefined ? {} : { code: receipt.code }),
      ...(receipt.message === undefined ? {} : { message: receipt.message }),
      ...(receipt.requiresApproval === undefined
        ? {}
        : { requiresApproval: receipt.requiresApproval }),
    } satisfies Omit<LinkAnswerBody, "relay">,
  });

  /**
   * The group view a task from the home carries, applied before the task so the task does not
   * find the target outside the group. Only from the computer this environment holds as the
   * group's home, or the first one when it holds none.
   */
  const applyAttachedView = Effect.fn("LinkChannel.applyAttachedView")(function* (
    bound: LinkInboundHandlers,
    body: LinkTaskBody,
    info: LinkInboundInfo,
    delivered: (
      envelope: ReturnType<typeof legacyEnvelopes>[number],
    ) => Parameters<LinkInboundHandlers["applyView"]>[0],
  ) {
    const view = body.view;
    if (view === undefined) return;
    const home = yield* bound.home(body.linkId, body.target.threadId);
    if (home !== null && home !== body.sender.environmentId) {
      return yield* Effect.logWarning("Ignored a group view a task brought from outside its home", {
        linkId: body.linkId,
      });
    }
    const [envelope] = legacyEnvelopes({
      type: "link.view",
      body: {
        linkId: body.linkId,
        sender: body.sender,
        target: body.target,
        view,
        version: view.version,
      },
    });
    yield* bound.applyView(delivered(envelope!), { ...info, version: view.version });
  });

  /**
   * Rule N2: a run already here wins over the start limit, then the limit, then the attached
   * view, then the usual checks. Answers on the channel either way.
   */
  const runTask = Effect.fn("LinkChannel.runTask")(function* (
    delivery: DesktopDelivery<LinkTaskBody>,
    context: { readonly receivedAt: number },
  ) {
    const { body } = delivery;
    const who = yield* vouched(delivery.from, body);
    if (who === null) return;
    const bound = yield* handlers;
    const info: LinkInboundInfo = { relay: who.sender.relay };
    const delivered = (envelope: ReturnType<typeof legacyEnvelopes>[number]) =>
      deliveryOf({
        id: envelope.id,
        body,
        sender: who.sender,
        receivedAt: context.receivedAt,
        envelope: envelope.body,
      });
    const [taskEnvelope] = legacyEnvelopes({ type: "link.task", body: withoutStamp(body) });
    const task = delivered(taskEnvelope!);
    const answer = (receipt: AnswerReceipt) =>
      who.attachment.write(answerOf(body, receipt)).pipe(Effect.mapError(retry));
    const existing = yield* bound.existing(task, info).pipe(Effect.mapError(retry));
    if (existing !== null) return yield* answer(existing);
    if ((yield* Clock.currentTimeMillis) - context.receivedAt > LINK_TASK_START_LIMIT_MS) {
      return yield* answer({ accepted: false, code: "expired" });
    }
    yield* applyAttachedView(bound, body, info, delivered).pipe(Effect.mapError(retry));
    const receipt = yield* bound
      .receive(task, info)
      .pipe(Effect.mapError(retry), Effect.flatMap(received));
    yield* answer(receipt);
  });

  /** A task that will not run through `runTask` (expired or failed ten times): N2 first, too. */
  const taskFailed = Effect.fn("LinkChannel.taskFailed")(function* (
    failed: DesktopFailedDelivery,
    reason: string,
  ) {
    const decoded = decodeTask(failed.body);
    if (Option.isNone(decoded)) return;
    const body = decoded.value;
    const attachment = yield* state.awaitAttachment;
    const account = yield* attachment.account;
    if (account === null) return;
    const sender = vouchedSender(failed.from, body, account);
    if (sender === null) return;
    const bound = yield* state.bound;
    const [taskEnvelope] = legacyEnvelopes({ type: "link.task", body: withoutStamp(body) });
    const task = deliveryOf({
      id: taskEnvelope!.id,
      body,
      sender,
      receivedAt: yield* Clock.currentTimeMillis,
      envelope: taskEnvelope!.body,
    });
    const receipt: AnswerReceipt = (yield* bound.existing(task, { relay: sender.relay })) ?? {
      accepted: false,
      code:
        reason === RelayMessageRefusal.expired
          ? "expired"
          : reason === "failed"
            ? "unavailable"
            : "invalid",
    };
    yield* attachment.write(answerOf(body, receipt));
  });

  /** `link.answer`, `link.status` and `link.result` end a task's marker, when they come from its target. */
  const fromTarget = Effect.fn("LinkChannel.fromTarget")(function* (
    taskId: string,
    sender: LinkThreadRef,
  ) {
    const marker = yield* markers.get(taskId);
    const expected = marker?.target ?? state.waiters.get(taskId)?.target;
    return {
      matches: expected === undefined || sameRef(expected, sender),
      marked: marker !== null,
    };
  });

  const runAnswer = Effect.fn("LinkChannel.runAnswer")(function* (
    delivery: DesktopDelivery<LinkAnswerBody>,
  ) {
    const { body } = delivery;
    if ((yield* vouched(delivery.from, body)) === null) return;
    // As every delivery, retried until LinkService binds, so it listens by then.
    yield* handlers;
    const target = yield* fromTarget(body.taskId, body.sender);
    if (!target.matches) return;
    yield* concludeTask(body.taskId, body, body);
  });

  /** At the home: a member's `link.membership`, as it came. */
  const runMembership = Effect.fn("LinkChannel.runMembership")(function* (
    delivery: DesktopDelivery<LinkMembershipBody>,
  ) {
    const { body } = delivery;
    const who = yield* vouched(delivery.from, body);
    if (who === null) return;
    const bound = yield* handlers;
    yield* bound
      .membership(body, { relay: who.sender.relay, version: body.version })
      .pipe(Effect.mapError(retry));
  });

  /** Any other link message, handed to LinkService as the envelope it replaces. */
  const runReceived = <A extends Addressed>(
    type: Exclude<LinkOutgoing["type"], "link.membership" | "link.answer">,
    taskIdOf?: (body: A) => string,
  ) =>
    Effect.fn("LinkChannel.runReceived")(function* (
      delivery: DesktopDelivery<A>,
      context: { readonly receivedAt: number },
    ) {
      const { body } = delivery;
      const who = yield* vouched(delivery.from, body);
      if (who === null) return;
      const target = taskIdOf === undefined ? null : yield* fromTarget(taskIdOf(body), body.sender);
      if (target !== null && !target.matches) return;
      const bound = yield* handlers;
      // The target reports only a task it took, and its run can report before the answer goes
      // out on the same key: a caller still waiting has its acceptance now.
      if (taskIdOf !== undefined && state.waiters.has(taskIdOf(body))) {
        const runState = "state" in body ? body.state : undefined;
        yield* resolveWaiter(taskIdOf(body), {
          linkId: body.linkId,
          sender: body.sender,
          target: body.target,
          taskId: taskIdOf(body) as LinkTaskAnswer["taskId"],
          accepted: true,
          ...(runState === "waiting_for_owner_approval" ? { requiresApproval: true } : {}),
        });
      }
      const info: LinkInboundInfo = {
        relay: who.sender.relay,
        ...("version" in body && typeof body.version === "number" ? { version: body.version } : {}),
      };
      const outgoing = { type, body: withoutStamp(body) } as LinkOutgoing;
      for (const envelope of legacyEnvelopes(outgoing)) {
        const delivered = deliveryOf({
          id: envelope.id,
          body,
          sender: who.sender,
          receivedAt: context.receivedAt,
          envelope: envelope.body,
        });
        if (type === "link.view") {
          yield* bound.applyView(delivered, info).pipe(Effect.mapError(retry));
        } else {
          yield* bound
            .receive(delivered, info)
            .pipe(Effect.mapError(retry), Effect.flatMap(received));
        }
      }
      // A status or result is a conclusion too (N1), once LinkService has it.
      if (target?.marked === true) yield* markers.remove(taskIdOf!(body));
    });

  /** After commit: a message the peer cannot take on the channel, the old way. */
  const sendOldWay = Effect.fn("LinkChannel.sendOldWay")(function* (outgoing: LinkOutgoing) {
    const bound = yield* state.bound;
    for (const envelope of legacyEnvelopes(outgoing)) yield* bound.sendLegacy(envelope);
  });

  /** The relay refused a message for good. `unsupported` sends it the old way. */
  const refused = (type: LinkOutgoing["type"] | "link.task") =>
    Effect.fn("LinkChannel.refused")(function* (
      message: DesktopSentMessage,
      code: string,
    ): Effect.fn.Return<void, DesktopMessageCallbackError> {
      const decoded = decoders.get(type)!(message.body) as Option.Option<Addressed>;
      if (Option.isNone(decoded)) return;
      const body = withoutStamp(decoded.value);
      const own = yield* LinkOwnWrite;
      // The channel itself refused the port's own write: the port takes it from here.
      if (own !== null && code === RelayMessageRefusal.unsupported) {
        own.refused = true;
        return;
      }
      if (type === "link.task") {
        const task = body as LinkOutgoingTask["body"];
        return yield* afterCommit(taskRefused({ ...task, taskId: task.task.taskId }, code));
      }
      const outgoing = { type, body } as LinkOutgoing;
      if (outgoing.type === "link.membership" && !outgoing.body.held) {
        yield* keepOlderLeaves;
      }
      if (code === RelayMessageRefusal.unsupported) {
        return yield* afterCommit(sendOldWay(outgoing));
      }
      yield* afterCommit(publish({ _tag: "Refused", message: outgoing, code }));
    });

  /** After commit: the relay could not deliver an event. LinkService recomputes; a task is ours. */
  const undeliveredLater = Effect.fn("LinkChannel.undelivered")(function* (
    notice: RelayUndeliveredBody,
  ) {
    if (notice.type !== LinkTaskMessage.type) {
      return yield* publish({ _tag: "Undelivered", notice });
    }
    const pending = (yield* markers.list()).find((row) => row.marker?.messageId === notice.id);
    if (pending === undefined || pending.marker === null) return;
    const { envelope } = pending.marker;
    yield* taskRefused(
      {
        linkId: envelope.linkId,
        sender: envelope.sender,
        target: envelope.target,
        taskId: pending.taskId,
      },
      notice.reason,
    );
  });
  const undelivered = (notice: RelayUndeliveredBody) =>
    (notice.type === LinkResultMessage.type ? resultMarks.dropSentAs(notice.id) : Effect.void).pipe(
      Effect.andThen(afterCommit(undeliveredLater(notice))),
    );

  /** The relay took a result: a start need not report it again. */
  const resultAccepted = Effect.fn("LinkChannel.resultAccepted")(function* (
    message: DesktopSentMessage,
  ) {
    const taskId = (message.body as { readonly taskId?: unknown }).taskId;
    if (typeof taskId !== "string") return;
    yield* resultMarks.put(taskId, yield* Clock.currentTimeMillis, message.id);
  });

  const types: ReadonlyArray<DesktopMessageHandling<unknown>> = [
    // A task, its answer and a stop go ahead of catch-up and of other link messages.
    handling({
      definition: LinkTaskMessage,
      prompt: true,
      run: runTask,
      onRefused: refused("link.task"),
      onFailed: (failed, reason) => afterCommit(taskFailed(failed, reason)),
    }),
    handling({
      definition: LinkAnswerMessage,
      prompt: true,
      run: runAnswer,
      onRefused: refused("link.answer"),
    }),
    handling({
      definition: LinkStatusMessage,
      run: runReceived("link.status", (body) => body.taskId),
      onRefused: refused("link.status"),
    }),
    handling({
      definition: LinkResultMessage,
      run: runReceived("link.result", (body) => body.taskId),
      onAccepted: resultAccepted,
      onRefused: refused("link.result"),
    }),
    handling({
      definition: LinkCancelMessage,
      prompt: true,
      run: runReceived("link.cancel"),
      onRefused: refused("link.cancel"),
    }),
    handling({
      definition: LinkViewMessage,
      run: runReceived("link.view"),
      onRefused: refused("link.view"),
    }),
    handling({
      definition: LinkMembershipMessage,
      run: runMembership,
      onRefused: refused("link.membership"),
    }),
    handling({
      definition: LinkActivityMessage,
      run: runReceived("link.activity"),
      onRefused: refused("link.activity"),
    }),
  ];

  return {
    types,
    undelivered: [{ prefix: LINK_MESSAGE_TYPE_PREFIX, onUndelivered: undelivered }],
    resume: resumeMoves(),
  };
};

type LinkTaskAnswer = LinkAnswerBody;

/** A receipt, or the channel's own `expired` for a task that waited too long to start. */
interface AnswerReceipt {
  readonly accepted: boolean;
  readonly code?: LinkAnswerCode | undefined;
  readonly message?: string | undefined;
  readonly requiresApproval?: boolean | undefined;
}
