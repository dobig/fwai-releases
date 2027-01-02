import type { LinkThreadRef } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";

import type {
  LinkChannelError,
  LinkChannelEvent,
  LinkInboundHandlers,
  LinkTaskAnswer,
} from "./LinkChannelPort.ts";

// fwai: what the link message types (registered below the channel) and the open port (built
// above it) share: answer waiters, events, the work callbacks leave for after their commit, and
// the channel's own writer once the port attaches it.

/** What `sendTask`'s `answer` resolves to; null is no answer within the wait. */
export type LinkTaskOutcome = LinkTaskAnswer | { readonly refused: string } | "unsupported" | null;

export interface LinkAnswerWaiter {
  /** The thread the task went to: only its answer counts. */
  readonly target: LinkThreadRef;
  readonly outcome: Deferred.Deferred<LinkTaskOutcome>;
}

/** The channel's side, which exists only once the channel is built. */
export interface LinkChannelAttachment {
  /** Writes one link message in a transaction of its own. */
  readonly write: (message: {
    readonly type: string;
    readonly key: string;
    readonly body: unknown;
  }) => Effect.Effect<void, LinkChannelError>;
  /** The account this environment is bound to, or null while unlinked. */
  readonly account: Effect.Effect<string | null>;
}

/**
 * Set around the port's own writes, so a refusal the channel gives inside the write (unlinked, or
 * an older relay) is told apart from one the relay gives later.
 */
export class LinkOwnWrite extends Context.Reference<{ refused: boolean } | null>(
  "t3/fwai/relayMessages/link/LinkChannelState/LinkOwnWrite",
  { defaultValue: () => null },
) {}

export interface LinkChannelStateService {
  /** By task id, from `sendTask` until its `answer` ends. */
  readonly waiters: Map<string, LinkAnswerWaiter>;
  readonly events: PubSub.PubSub<LinkChannelEvent>;
  /**
   * Work a channel callback leaves for later: callbacks run inside the channel's transaction, so
   * anything that reaches LinkService runs here, in order, outside it. A rollback does not take
   * a job back, so each one is safe to run twice.
   */
  readonly later: (job: Effect.Effect<void>) => Effect.Effect<void>;
  /** LinkService's handlers, waiting for it to bind. */
  readonly bound: Effect.Effect<LinkInboundHandlers>;
  readonly setBound: (handlers: LinkInboundHandlers) => Effect.Effect<void>;
  readonly attach: (attachment: LinkChannelAttachment) => Effect.Effect<void>;
  /** Null until the port attaches the channel. */
  readonly attachment: Effect.Effect<LinkChannelAttachment | null>;
  readonly awaitAttachment: Effect.Effect<LinkChannelAttachment>;
  /** The channel itself refused a write of ours: unlinked or an older relay, until a sync. */
  downgraded: boolean;
}

/** Provided with `LinkInbound`; null where it is not, and then no link type is registered. */
export class LinkChannelState extends Context.Reference<LinkChannelStateService | null>(
  "t3/fwai/relayMessages/link/LinkChannelState",
  { defaultValue: () => null },
) {}

export const makeLinkChannelState: Effect.Effect<LinkChannelStateService, never, Scope.Scope> =
  Effect.gen(function* () {
    const events = yield* PubSub.unbounded<LinkChannelEvent>();
    const jobs = yield* Queue.unbounded<Effect.Effect<void>>();
    const bound = yield* Deferred.make<void>();
    let current: LinkInboundHandlers | null = null;
    const attached = yield* Deferred.make<LinkChannelAttachment>();
    yield* Queue.take(jobs).pipe(
      Effect.flatMap((job) =>
        job.pipe(
          Effect.catchCauseIf(
            (cause) => !Cause.hasInterrupts(cause),
            (cause) => Effect.logWarning("A linked-thread channel job failed", { cause }),
          ),
        ),
      ),
      Effect.forever,
      Effect.forkScoped,
    );
    return {
      waiters: new Map<string, LinkAnswerWaiter>(),
      events,
      later: (job) => Queue.offer(jobs, job).pipe(Effect.asVoid),
      bound: Deferred.await(bound).pipe(Effect.map(() => current!)),
      setBound: (handlers) =>
        Effect.suspend(() => {
          current = handlers;
          return Deferred.succeed(bound, undefined).pipe(Effect.asVoid);
        }),
      attach: (attachment) => Deferred.succeed(attached, attachment).pipe(Effect.asVoid),
      attachment: Deferred.poll(attached).pipe(
        Effect.flatMap(
          Option.match({
            onNone: () => Effect.succeed(null),
            onSome: (done) => done,
          }),
        ),
      ),
      awaitAttachment: Deferred.await(attached),
      downgraded: false,
    } satisfies LinkChannelStateService;
  });
