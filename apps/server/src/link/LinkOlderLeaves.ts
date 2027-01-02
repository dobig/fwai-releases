import type { EnvironmentId, LinkGroupId, ThreadId } from "@t3tools/contracts";
import type { RelayLinkEnvelope } from "@t3tools/contracts/relay";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

import { legacyEnvelopes } from "../fwai/relayMessages/link/linkChannelWire.ts";
import type { LinkStore, LinkStoreError } from "./LinkStore.ts";

// fwai: the leaves a build from before kept leaves queued, kept once. Both the link channel's
// registration, built before the channel's first sync, and LinkService run it; the marker it
// commits makes the later runs do nothing.

/** How long an envelope, and a kept leave, may still go. */
export const OUTBOX_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** The id of a thread's own leave: a home's removal of a member is named after the member. */
export const ownLeaveId = (environmentId: EnvironmentId, linkId: LinkGroupId, threadId: ThreadId) =>
  `left:${linkId}:${environmentId}:${threadId}`;

export const isOwnLeaveIn = (environmentId: EnvironmentId) => (envelope: RelayLinkEnvelope) =>
  envelope.body.kind === "member-left" &&
  envelope.sender.environmentId === environmentId &&
  envelope.id === ownLeaveId(environmentId, envelope.linkId, envelope.sender.threadId);

/**
 * Each leave an older build queued (either outbox) or parked in the last day, for a group the
 * thread no longer holds, kept as of then; one the home answered since (`leftAt`) stays behind.
 * Reads and writes commit together with the marker.
 */
export const adoptOlderLeaves = (input: {
  readonly store: LinkStore["Service"];
  readonly environmentId: EnvironmentId;
}): Effect.Effect<void, LinkStoreError> => {
  const { store } = input;
  const isOwnLeave = isOwnLeaveIn(input.environmentId);
  return store.transaction(
    Effect.gen(function* () {
      if (yield* store.leavingAdopted) return;
      const sinceMs = (yield* Clock.currentTimeMillis) - OUTBOX_MAX_AGE_MS;
      const memberships = yield* store.listRemoteMemberships;
      const found = new Map<string, { envelope: RelayLinkEnvelope; atMs: number }>();
      const leftAtVersion = (envelope: RelayLinkEnvelope) =>
        envelope.body.kind === "member-left" ? (envelope.body.version ?? 0) : 0;
      const note = Effect.fn("LinkOlderLeaves.note")(function* (
        envelope: RelayLinkEnvelope,
        atMs: number,
      ) {
        if (!isOwnLeave(envelope) || atMs < sinceMs) return;
        const { linkId } = envelope;
        const { threadId } = envelope.sender;
        if (memberships.some((held) => held.linkId === linkId && held.threadId === threadId)) {
          return;
        }
        const left = yield* store.leftAt(linkId, threadId);
        if (left !== null && left > leftAtVersion(envelope)) return;
        const key = `${linkId}|${threadId}`;
        const earlier = found.get(key);
        const newer =
          earlier === undefined || leftAtVersion(envelope) >= leftAtVersion(earlier.envelope);
        found.set(key, {
          envelope: newer ? envelope : earlier.envelope,
          atMs: Math.min(atMs, earlier?.atMs ?? atMs),
        });
      });
      for (const { envelope, atMs } of yield* store.listRefused(sinceMs)) {
        yield* note(envelope, atMs);
      }
      for (const { envelope, createdAtMs } of yield* store.listOutbox) {
        yield* note(envelope, createdAtMs);
      }
      for (const { body, atMs } of yield* store.queuedChannelLeaves) {
        const { relay: _relay, ...unstamped } = body;
        for (const envelope of legacyEnvelopes({ type: "link.membership", body: unstamped })) {
          yield* note(envelope, atMs);
        }
      }
      yield* store.adoptLeaving(Array.from(found.values()));
    }),
  );
};
