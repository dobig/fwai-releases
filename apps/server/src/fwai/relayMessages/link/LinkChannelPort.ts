import type {
  LinkActivityBody,
  LinkAnswerBody,
  LinkCancelBody,
  LinkGroupView,
  LinkMembershipBody,
  LinkRelayStamp,
  LinkResultBody,
  LinkStatusBody,
  LinkTaskBody,
  LinkViewBody,
  RelayUndeliveredBody,
} from "@t3tools/contracts/fwai/relayApi";
import type {
  RelayLinkDelivery,
  RelayLinkEnvelope,
  RelayLinkReceipt,
} from "@t3tools/contracts/relay";
import * as Context from "effect/Context";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { LinkChannelState, makeLinkChannelState } from "./LinkChannelState.ts";

// fwai: how the link business (LinkService) and the message channel meet. The channel is built
// below LinkService, so neither imports the other: LinkService asks `LinkChannelPort` to send and
// binds `LinkInbound` to receive.

/** The requester's view of an assignee's answer to a task. */
export type LinkTaskAnswer = LinkAnswerBody;

type WithoutStamp<A> = Omit<A, "relay">;

/** Every link message other than a task, as its sender writes it. */
export type LinkOutgoing =
  | { readonly type: "link.view"; readonly body: WithoutStamp<LinkViewBody> }
  | { readonly type: "link.membership"; readonly body: WithoutStamp<LinkMembershipBody> }
  | { readonly type: "link.cancel"; readonly body: WithoutStamp<LinkCancelBody> }
  | { readonly type: "link.answer"; readonly body: WithoutStamp<LinkAnswerBody> }
  | { readonly type: "link.status"; readonly body: WithoutStamp<LinkStatusBody> }
  | { readonly type: "link.result"; readonly body: WithoutStamp<LinkResultBody> }
  | { readonly type: "link.activity"; readonly body: WithoutStamp<LinkActivityBody> };

/** What the channel learns after the fact. */
export type LinkChannelEvent =
  /**
   * A late answer, or the relay's refusal of the task as one. Its sender is checked against the
   * target only while the task has a marker or a waiter: LinkService checks it against its own
   * task. One that does not accept keeps the marker: `clearPending` once the task is failed.
   */
  | { readonly _tag: "LateAnswer"; readonly answer: LinkTaskAnswer }
  /** The relay refused a message for good, e.g. a view for want of the home's own share. */
  | { readonly _tag: "Refused"; readonly message: LinkOutgoing; readonly code: string }
  /**
   * An event the relay accepted but could not deliver. The outbox row is gone by then: recompute
   * from `type` and `key` (`linkTargetKey`, `linkTaskKey`) what still has to go. Never for
   * `link.task`: the port moves the task to the old path or fails it itself.
   */
  | { readonly _tag: "Undelivered"; readonly notice: RelayUndeliveredBody };

export class LinkChannelError extends Schema.TaggedError<LinkChannelError>()("LinkChannelError", {
  reason: Schema.Literals(["closed", "outbox_full", "invalid", "storage"]),
}) {}

export interface LinkPendingTask {
  readonly taskId: string;
  readonly createdAtMs: number;
  /** False: the marker belongs to an earlier binding and can never conclude. */
  readonly current: boolean;
}

export interface LinkChannelPortService {
  /** The stage is open, the environment is bound and the relay takes link messages. */
  readonly open: Effect.Effect<boolean>;
  /**
   * One SQLite transaction: `record` (the requester's intent), the "no conclusion yet" marker and
   * the outbox row. The answer's waiter is in place before the row can go out.
   */
  readonly sendTask: <E>(input: {
    readonly task: WithoutStamp<Omit<LinkTaskBody, "view">>;
    readonly view?: LinkGroupView;
    readonly record: Effect.Effect<void, E>;
  }) => Effect.Effect<
    {
      /**
       * The answer within `wait`; `refused` is the relay's final refusal (the task fails);
       * `unsupported` sends it the old way; null is no answer yet.
       */
      readonly answer: (
        wait: Duration.Input,
      ) => Effect.Effect<LinkTaskAnswer | { readonly refused: string } | "unsupported" | null>;
    },
    E | LinkChannelError
  >;
  /**
   * Any other link message; where the peer cannot take it, the port falls back to the old path.
   * `background`: catch-up, paced under its group so new messages keep their room at the relay.
   */
  readonly send: (
    message: LinkOutgoing,
    options?: { readonly background?: boolean },
  ) => Effect.Effect<void, LinkChannelError>;
  /** Tasks sent on the channel that have no conclusion yet. */
  readonly pending: Effect.Effect<ReadonlyArray<LinkPendingTask>>;
  readonly clearPending: (taskId: string) => Effect.Effect<void>;
  /** Forces a sync and handles what it brought for the task; false when the sync failed. */
  readonly settle: (taskId: string) => Effect.Effect<boolean>;
  /** Each successful sync. */
  readonly synced: Stream.Stream<void>;
  /** Start and each new binding: time to resend views and memberships. */
  readonly reconcile: Stream.Stream<void>;
  readonly events: Stream.Stream<LinkChannelEvent>;
}

const closedPort: LinkChannelPortService = {
  open: Effect.succeed(false),
  sendTask: () => Effect.fail(new LinkChannelError({ reason: "closed" })),
  send: () => Effect.fail(new LinkChannelError({ reason: "closed" })),
  pending: Effect.succeed([]),
  clearPending: () => Effect.void,
  settle: () => Effect.succeed(false),
  synced: Stream.empty,
  reconcile: Stream.empty,
  events: Stream.empty,
};

/** Closed unless the channel provides the open one: links keep their envelopes. */
export class LinkChannelPort extends Context.Reference<LinkChannelPortService>(
  "t3/fwai/relayMessages/link/LinkChannelPort",
  { defaultValue: () => closedPort },
) {}

/** What a channel delivery carries beyond the old envelope. */
export interface LinkInboundInfo {
  readonly relay: LinkRelayStamp;
  /** `link.view` and `link.membership`: the version they name, also for a removal. */
  readonly version?: number;
}

/** Fails the delivery so the channel retries it, e.g. on an internal error. */
export class LinkInboundRetry extends Schema.TaggedError<LinkInboundRetry>()("LinkInboundRetry", {
  cause: Schema.Defect(),
}) {}

/**
 * What LinkService does with link messages the channel received, in the old delivery's shape so
 * the envelope path's checks apply unchanged.
 */
export interface LinkInboundHandlers {
  /** This environment already runs the task: record it again and answer; null when it does not. */
  readonly existing: (
    delivery: RelayLinkDelivery,
    info: LinkInboundInfo,
  ) => Effect.Effect<RelayLinkReceipt | null, LinkInboundRetry>;
  readonly applyView: (
    delivery: RelayLinkDelivery,
    info: LinkInboundInfo,
  ) => Effect.Effect<void, LinkInboundRetry>;
  /** At the home: a member's `link.membership`, which the old envelopes had only as leaving. */
  readonly membership: (
    body: LinkMembershipBody,
    info: LinkInboundInfo,
  ) => Effect.Effect<void, LinkInboundRetry>;
  readonly receive: (
    delivery: RelayLinkDelivery,
    info: LinkInboundInfo,
  ) => Effect.Effect<RelayLinkReceipt, LinkInboundRetry>;
  /** For a peer that cannot take the channel: the old `link_outbox`. */
  readonly sendLegacy: (envelope: RelayLinkEnvelope) => Effect.Effect<void>;
  /**
   * The environment this one holds as the group's home for that member thread, null when it holds
   * no membership. A view a task brings applies only from that computer, or from the first one
   * while none is held.
   */
  readonly home: (
    linkId: RelayLinkDelivery["linkId"],
    threadId: RelayLinkDelivery["target"]["threadId"],
  ) => Effect.Effect<string | null, LinkInboundRetry>;
}

export class LinkInboundUnbound extends Schema.TaggedError<LinkInboundUnbound>()(
  "LinkInboundUnbound",
  {},
) {}

export interface LinkInboundService {
  /** LinkService binds once as it starts. */
  readonly bind: (handlers: LinkInboundHandlers) => Effect.Effect<void>;
  /** Fails until bound, so the channel counts the delivery as failed and retries it. */
  readonly handlers: Effect.Effect<LinkInboundHandlers, LinkInboundUnbound>;
}

/** Unbound unless `layerInbound` is provided, as with `LinkTurnContext`. */
export class LinkInbound extends Context.Reference<LinkInboundService>(
  "t3/fwai/relayMessages/link/LinkInbound",
  {
    defaultValue: () => ({
      bind: () => Effect.void,
      handlers: Effect.fail(new LinkInboundUnbound()),
    }),
  },
) {}

/** Also the state the link types and the open port share (`LinkChannelState`). */
export const layerInbound = Layer.effectContext(
  Effect.gen(function* () {
    const state = yield* makeLinkChannelState;
    let bound: LinkInboundHandlers | null = null;
    const inbound: LinkInboundService = {
      bind: Effect.fn("LinkInbound.bind")(function* (handlers: LinkInboundHandlers) {
        bound = handlers;
        yield* state.setBound(handlers);
      }),
      handlers: Effect.suspend(() =>
        bound === null ? Effect.fail(new LinkInboundUnbound()) : Effect.succeed(bound),
      ),
    };
    return Context.make(LinkInbound, inbound).pipe(Context.add(LinkChannelState, state));
  }),
);
