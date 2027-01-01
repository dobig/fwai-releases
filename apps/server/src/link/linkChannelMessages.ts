import type { LinkActivityEntry } from "@t3tools/contracts";
import type { RelayLinkEnvelope } from "@t3tools/contracts/relay";

import type { LinkOutgoing } from "../fwai/relayMessages/link/LinkChannelPort.ts";

// fwai: the old link envelopes as message channel messages. LinkService keeps building
// envelopes, so the old outbox and the channel carry the same thing.

export interface LinkOutgoingOptions {
  /** A view's version; for `member-left` from the home, the version that removed the member. */
  readonly version?: number;
  /** `member-left` from a member to the group's home: its thread no longer holds its place. */
  readonly toHome?: boolean;
  /** `activity`: the sender's latest entries in the group, newest last. */
  readonly entries?: ReadonlyArray<LinkActivityEntry>;
}

/** The channel message an envelope becomes; null for a task, which goes through `sendTask`. */
export function linkOutgoing(
  envelope: RelayLinkEnvelope,
  options: LinkOutgoingOptions = {},
): LinkOutgoing | null {
  const base = { linkId: envelope.linkId, sender: envelope.sender, target: envelope.target };
  const body = envelope.body;
  switch (body.kind) {
    case "task":
      return null;
    case "member-joined": {
      const version = body.version ?? options.version ?? 0;
      return {
        type: "link.view",
        body: {
          ...base,
          view: { linkName: body.linkName, status: body.status, members: body.members, version },
          version,
        },
      };
    }
    case "member-left": {
      const reason = body.reason === undefined ? {} : { reason: body.reason };
      const version = body.version ?? options.version ?? 0;
      return options.toHome === true
        ? { type: "link.membership", body: { ...base, held: false, version, ...reason } }
        : { type: "link.view", body: { ...base, view: null, version, ...reason } };
    }
    case "member-held":
      return {
        type: "link.membership",
        body: { ...base, held: true, version: body.version },
      };
    case "cancel":
      return {
        type: "link.cancel",
        body: { ...base, taskId: body.taskId, stoppedBy: body.stoppedBy },
      };
    case "status":
      return {
        type: "link.status",
        body: {
          ...base,
          taskId: body.taskId,
          state: body.state,
          ...(body.ask === true ? { ask: true as const } : {}),
        },
      };
    case "result":
      return {
        type: "link.result",
        body: {
          ...base,
          taskId: body.taskId,
          outcome: body.outcome,
          text: body.text,
          ...(body.stoppedBy === undefined ? {} : { stoppedBy: body.stoppedBy }),
        },
      };
    case "activity":
      return { type: "link.activity", body: { ...base, entries: options.entries ?? [body.entry] } };
  }
}
