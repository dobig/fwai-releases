import type { ThreadId } from "@t3tools/contracts";
import type { ShareStatusBody } from "@t3tools/contracts/fwai/relayApi";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

// fwai: where the channel's `share.*` callbacks meet RelayGrantSync. The channel is built below
// the thread-share service, so its callbacks only publish here, and RelayGrantSync binds what a
// `share.status` delivery does.

/** What the relay concluded about a `share.*` message this environment sent. */
export type ShareChannelEvent =
  | {
      readonly _tag: "Accepted";
      readonly type: string;
      readonly id: string;
      readonly threadId?: ThreadId;
    }
  | {
      readonly _tag: "Refused";
      readonly type: string;
      readonly id: string;
      readonly code: string;
      readonly threadId?: ThreadId;
    }
  /** The relay cannot take shares on the channel now: an older relay, or its switch closed. */
  | { readonly _tag: "Unavailable" };

/** Fails a `share.status` delivery so the channel retries it. */
export class ShareStatusRetry extends Schema.TaggedError<ShareStatusRetry>()("ShareStatusRetry", {
  cause: Schema.Defect(),
}) {}

export class ShareChannelUnbound extends Schema.TaggedError<ShareChannelUnbound>()(
  "ShareChannelUnbound",
  {},
) {}

/** Applies the relay's status for one thread; idempotent, since the channel may run it again. */
export type ShareStatusHandler = (body: ShareStatusBody) => Effect.Effect<void, ShareStatusRetry>;

export interface ShareChannelService {
  /** Provided beside the channel; without it nothing could use the types, so none register. */
  readonly available: boolean;
  /** The share types are registered on the channel: `share.*` may be sent. */
  readonly registered: Effect.Effect<boolean>;
  readonly markRegistered: Effect.Effect<void>;
  /** RelayGrantSync binds once as it starts. */
  readonly bind: (handler: ShareStatusHandler) => Effect.Effect<void>;
  /** Fails until bound, so a delivery that comes first is retried. */
  readonly handler: Effect.Effect<ShareStatusHandler, ShareChannelUnbound>;
  /** From the channel's callbacks, inside their transaction: it only signals. */
  readonly publish: (event: ShareChannelEvent) => Effect.Effect<void>;
  /** Every event from the moment this returns. */
  readonly subscribe: Effect.Effect<Stream.Stream<ShareChannelEvent>, never, Scope.Scope>;
}

const unregistered: ShareChannelService = {
  available: false,
  registered: Effect.succeed(false),
  markRegistered: Effect.void,
  bind: () => Effect.void,
  handler: Effect.fail(new ShareChannelUnbound()),
  publish: () => Effect.void,
  subscribe: Effect.succeed(Stream.never),
};

/**
 * Set while this environment writes a share message. The channel refuses a write it cannot send
 * (unlinked, or an older relay) inside `send`, so the writer learns it here rather than later.
 */
export const ShareWriting = Context.Reference<{ refused: string | null } | null>(
  "t3/fwai/relayMessages/share/ShareWriting",
  { defaultValue: () => null },
);

/** Unregistered unless `layer` is provided: shares keep the old path. */
export class ShareChannel extends Context.Reference<ShareChannelService>(
  "t3/fwai/relayMessages/share/ShareChannel",
  { defaultValue: () => unregistered },
) {}

export const layer = Layer.effect(
  ShareChannel,
  Effect.gen(function* () {
    const events = yield* PubSub.unbounded<ShareChannelEvent>();
    let registered = false;
    let bound: ShareStatusHandler | null = null;
    return {
      available: true,
      registered: Effect.sync(() => registered),
      markRegistered: Effect.sync(() => {
        registered = true;
      }),
      bind: Effect.fn("ShareChannel.bind")((handler: ShareStatusHandler) =>
        Effect.sync(() => {
          bound = handler;
        }),
      ),
      handler: Effect.suspend(() =>
        bound === null ? Effect.fail(new ShareChannelUnbound()) : Effect.succeed(bound),
      ),
      publish: Effect.fn("ShareChannel.publish")(function* (event: ShareChannelEvent) {
        yield* PubSub.publish(events, event);
      }),
      subscribe: PubSub.subscribe(events).pipe(Effect.map(Stream.fromSubscription)),
    } satisfies ShareChannelService;
  }),
);
