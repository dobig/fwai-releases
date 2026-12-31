import { LINK_ACTIVITY_PER_MEMBER } from "@t3tools/contracts";
import { LINK_MESSAGE_TYPES, linkTaskKey } from "@t3tools/contracts/fwai/relayApi";
import type * as Duration from "effect/Duration";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import * as Stream from "effect/Stream";

import { fwaiServerFeatureOpen } from "../../fwaiFeatureGate.ts";
import { bindingKey } from "../RelayMessageCore.ts";
import {
  RelayMessageBinding,
  RelayMessageCatchUp,
  RelayMessageChannel,
} from "../RelayMessageChannel.ts";
import {
  LinkChannelError,
  LinkChannelPort,
  type LinkChannelPortService,
  type LinkOutgoing,
  type LinkPendingTask,
} from "./LinkChannelPort.ts";
import { LinkChannelState, LinkOwnWrite, type LinkTaskOutcome } from "./LinkChannelState.ts";
import { legacyEnvelopes, outgoingKey, type LinkOutgoingTask } from "./linkChannelWire.ts";
import { makeLinkPendingMarkers } from "./linkPendingMarkers.ts";

// fwai: the open `LinkChannelPort`, built over the channel. Where the `linkMessages` stage is
// closed it only reads and clears the markers left from when it was open, so their deadlines
// still end.

const decoders = new Map<string, (body: unknown) => Option.Option<unknown>>(
  LINK_MESSAGE_TYPES.map((definition) => [
    definition.type,
    Schema.decodeUnknownOption(definition.body as Schema.Codec<unknown, unknown>),
  ]),
);

const closed = () => Effect.fail(new LinkChannelError({ reason: "closed" }));

const toChannelError = (error: { readonly _tag: string }) =>
  new LinkChannelError({
    reason:
      error._tag === "RelayMessageOutboxFull"
        ? "outbox_full"
        : error._tag === "RelayMessageInvalid"
          ? "invalid"
          : "storage",
  });

/** The body as its type's schema reads it; a body the relay would refuse never goes out. */
const checked = Effect.fn("LinkChannelPort.checked")(function* (
  message: LinkOutgoing | LinkOutgoingTask,
) {
  if (Option.isNone(decoders.get(message.type)!(message.body))) {
    return yield* new LinkChannelError({ reason: "invalid" });
  }
});

/** An inbox key from another environment carries the sender's prefix before its own key. */
const keyIs = (key: string, own: string) => key === own || key.endsWith(`/${own}`);

export const layer = Layer.effect(
  LinkChannelPort,
  Effect.gen(function* () {
    const state = yield* LinkChannelState;
    const sql = yield* SqlClient.SqlClient;
    const binding = yield* RelayMessageBinding;
    const markers = makeLinkPendingMarkers(sql);

    // The binding last seen: a moment unlinked does not make every marker an earlier binding's.
    let lastKey = yield* binding.read.pipe(
      Effect.map((current) => (current === null ? null : bindingKey(current))),
    );
    const pending: Effect.Effect<ReadonlyArray<LinkPendingTask>> = Effect.gen(function* () {
      const live = yield* binding.read;
      const current = live === null ? lastKey : bindingKey(live);
      return (yield* markers.list())
        .filter(({ marker }) => marker?.legacy !== true)
        .map(({ taskId, marker }): LinkPendingTask => ({
          taskId,
          createdAtMs: marker?.createdAtMs ?? 0,
          current: marker !== null && marker.binding === current,
        }));
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not read linked tasks waiting on the channel", { cause }).pipe(
          Effect.as([]),
        ),
      ),
    );
    const clearPending = (taskId: string) =>
      markers
        .remove(taskId)
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Could not clear a linked task's marker", { taskId, cause }),
          ),
        );

    if (state === null || !(yield* fwaiServerFeatureOpen("linkMessages"))) {
      return {
        open: Effect.succeed(false),
        sendTask: closed,
        send: closed,
        pending,
        clearPending,
        // Nothing can come for the task on the channel any more: the deadline may conclude it.
        settle: () => Effect.succeed(true),
        synced: Stream.empty,
        reconcile: Stream.empty,
        events: Stream.empty,
      } satisfies LinkChannelPortService;
    }

    const channel = yield* RelayMessageChannel;
    const catchUp = yield* RelayMessageCatchUp;

    /** A write in a transaction of its own; true when the channel itself refused it at once. */
    const write = Effect.fn("LinkChannelPort.write")(function* (message: {
      readonly type: string;
      readonly key: string;
      readonly body: unknown;
      readonly background?: string;
    }) {
      const own = { refused: false };
      yield* sql
        .withTransaction(channel.send(message))
        .pipe(Effect.provideService(LinkOwnWrite, own), Effect.mapError(toChannelError));
      if (own.refused) state.downgraded = true;
      return own.refused;
    });

    yield* state.attach({
      write: (message) => write(message).pipe(Effect.asVoid),
      account: binding.peek.pipe(Effect.map((current) => current?.accountId ?? null)),
    });

    // A successful sync means the relay takes the channel again.
    yield* catchUp.synced.pipe(
      Stream.runForEach(() =>
        Effect.sync(() => {
          state.downgraded = false;
        }),
      ),
      Effect.forkScoped,
    );

    // A task's answer can never come under another binding: its waiter ends with no answer.
    yield* channel.bindings.pipe(
      Stream.runForEach((next) =>
        Effect.sync(() => {
          const key = bindingKey(next);
          if (key === lastKey) return;
          lastKey = key;
          for (const waiter of state.waiters.values()) {
            Deferred.doneUnsafe(waiter.outcome, Effect.succeed(null));
          }
          state.waiters.clear();
        }),
      ),
      Effect.forkScoped,
    );

    // After the caller's commit: a rolled back message never goes the old way.
    const fallBack = (message: LinkOutgoing) =>
      sql.afterCommit(
        state.later(
          Effect.gen(function* () {
            const bound = yield* state.bound;
            for (const envelope of legacyEnvelopes(message)) yield* bound.sendLegacy(envelope);
          }),
        ),
      );

    const send = Effect.fn("LinkChannelPort.send")(function* (
      input: LinkOutgoing,
      options?: { readonly background?: boolean },
    ) {
      const message: LinkOutgoing =
        input.type === "link.activity"
          ? {
              type: input.type,
              body: { ...input.body, entries: input.body.entries.slice(-LINK_ACTIVITY_PER_MEMBER) },
            }
          : input;
      yield* checked(message);
      const refused = yield* write({
        type: message.type,
        key: outgoingKey(message),
        body: message.body,
        ...(options?.background === true ? { background: message.body.linkId } : {}),
      });
      if (refused) yield* fallBack(message);
    });

    const sendTask = Effect.fn("LinkChannelPort.sendTask")(function* <E>(
      input: Parameters<LinkChannelPortService["sendTask"]>[0] & {
        readonly record: Effect.Effect<void, E>;
      },
    ) {
      const message: LinkOutgoingTask = {
        type: "link.task",
        body: { ...input.task, ...(input.view === undefined ? {} : { view: input.view }) },
      };
      yield* checked(message);
      const taskId = message.body.task.taskId;
      const outcome = yield* Deferred.make<LinkTaskOutcome>();
      // In place before the row can go out, so an answer that comes first is kept.
      state.waiters.set(taskId, { target: message.body.target, outcome });
      const own = { refused: false };
      const forget = Effect.sync(() => {
        if (state.waiters.get(taskId)?.outcome === outcome) state.waiters.delete(taskId);
      });
      yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* input.record;
            const id = yield* channel
              .send({ type: message.type, key: outgoingKey(message), body: message.body })
              .pipe(Effect.provideService(LinkOwnWrite, own), Effect.mapError(toChannelError));
            if (own.refused) return;
            // The core took the row under the binding it read, so the task always gets its marker;
            // read just after, and should it be gone by then, the last one seen.
            const stamp = yield* binding.peek;
            yield* markers.put(taskId, {
              binding: stamp === null ? (lastKey ?? "") : bindingKey(stamp),
              createdAtMs: yield* Clock.currentTimeMillis,
              messageId: id,
              target: message.body.target,
              envelope: legacyEnvelopes(message)[0]!,
            });
          }),
        )
        .pipe(
          Effect.catchIf(SqlError.isSqlError, () =>
            Effect.fail(new LinkChannelError({ reason: "storage" })),
          ),
          Effect.onError(() => forget),
        );
      if (own.refused) {
        state.downgraded = true;
        yield* forget;
        return { answer: () => Effect.succeed("unsupported" as const) };
      }
      return {
        answer: (wait: Duration.Input) =>
          Deferred.await(outcome).pipe(
            Effect.timeoutOption(wait),
            Effect.ensuring(forget),
            // An answer that landed as the wait ended still counts.
            Effect.flatMap((answered) =>
              Option.isSome(answered)
                ? Effect.succeed(answered.value)
                : Deferred.isDoneUnsafe(outcome)
                  ? Deferred.await(outcome)
                  : Effect.succeed(null),
            ),
          ),
      };
    });

    return {
      open: Effect.gen(function* () {
        if (state.downgraded) return false;
        return (yield* binding.peek) !== null;
      }),
      sendTask,
      send,
      pending,
      clearPending,
      settle: (taskId) => {
        const own = linkTaskKey(taskId);
        return catchUp.catchUp(
          (delivery) => delivery.type.startsWith("link.") && keyIs(delivery.key, own),
        );
      },
      synced: catchUp.synced,
      reconcile: Stream.concat(
        Stream.succeed<void>(undefined),
        Stream.map(channel.bindings, (): void => undefined),
      ),
      events: Stream.fromPubSub(state.events),
    } satisfies LinkChannelPortService;
  }),
);
