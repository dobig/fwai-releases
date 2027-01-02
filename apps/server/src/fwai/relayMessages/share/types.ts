import { ThreadId } from "@t3tools/contracts";
import {
  ShareGrantsMessage,
  ShareReportMessage,
  ShareStatusMessage,
  shareThreadKey,
  type ShareGrantsBody,
  type ShareStatusBody,
} from "@t3tools/contracts/fwai/relayApi";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as RelayMessageTypes from "../RelayMessageTypes.ts";
import type { DesktopFeatureMessages } from "../undelivered.ts";
import { ShareAcceptedSignal } from "./ShareAcceptedSignal.ts";
import { ShareChannel, ShareWriting } from "./ShareChannel.ts";

// fwai: thread shares on the message channel (`share.*`). This environment sends each thread's
// grants (`prompt`, so a revocation goes ahead of everything) and a report of its shared threads;
// the relay's `share.status` runs outside any transaction, since recording it dispatches commands.
// RelayGrantSync decides which path, old or channel, carries a change.

const threadOf = (body: unknown): ThreadId | undefined =>
  typeof body === "object" &&
  body !== null &&
  "threadId" in body &&
  typeof body.threadId === "string"
    ? ThreadId.make(body.threadId)
    : undefined;

export const shareDesktopMessages: Effect.Effect<DesktopFeatureMessages> = Effect.gen(function* () {
  const channel = yield* ShareChannel;
  if (!channel.available) return { types: [], undelivered: [] };
  const signal = yield* Effect.serviceOption(ShareAcceptedSignal);
  yield* channel.markRegistered;
  const onRefused = Effect.fn("ShareMessages.refused")(function* (
    message: RelayMessageTypes.DesktopSentMessage,
    code: string,
  ) {
    const writing = yield* ShareWriting;
    if (writing !== null) {
      writing.refused = code;
      return;
    }
    const threadId = threadOf(message.body);
    yield* channel.publish({
      _tag: "Refused",
      type: message.type,
      id: message.id,
      code,
      ...(threadId === undefined ? {} : { threadId }),
    });
  });
  return {
    types: [
      RelayMessageTypes.handling({
        definition: ShareGrantsMessage,
        prompt: true,
        onAccepted: Effect.fn("ShareMessages.grantsAccepted")(function* (message) {
          const body = message.body as ShareGrantsBody;
          const threadId = ThreadId.make(body.threadId);
          yield* channel.publish({
            _tag: "Accepted",
            type: message.type,
            id: message.id,
            threadId,
          });
          if (body.shares.length > 0 && Option.isSome(signal)) {
            yield* signal.value.accepted(threadId);
          }
        }),
        onRefused,
      }),
      RelayMessageTypes.handling({
        definition: ShareReportMessage,
        onAccepted: (message) =>
          channel.publish({ _tag: "Accepted", type: message.type, id: message.id }),
        onRefused,
      }),
      RelayMessageTypes.handling({
        definition: ShareStatusMessage,
        reserved: true,
        onUnavailable: channel.publish({ _tag: "Unavailable" }),
        run: Effect.fn("ShareMessages.status")(
          function* (delivery: RelayMessageTypes.DesktopDelivery<ShareStatusBody>) {
            // Only the relay decides a status, and only for the key it names.
            if (delivery.from !== undefined) return;
            if (delivery.key !== shareThreadKey(delivery.body.threadId)) return;
            const handler = yield* channel.handler;
            yield* handler(delivery.body);
          },
          Effect.mapError((cause) => new RelayMessageTypes.DesktopMessageHandlerError({ cause })),
        ),
      }),
    ],
    undelivered: [],
  };
});
