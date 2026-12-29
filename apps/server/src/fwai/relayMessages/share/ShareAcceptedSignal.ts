import type { ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as ShareChannel from "./ShareChannel.ts";

// fwai: a thread's shares reached the relay, or the relay changed their status. Links listen for
// it to resend a view the relay refused for want of a share. Both share paths, old and new, fire
// it. Its layer also provides `ShareChannel`, so the channel's share callbacks and RelayGrantSync
// meet wherever the channel provides this signal.

export class ShareAcceptedSignal extends Context.Service<
  ShareAcceptedSignal,
  {
    /**
     * Only signals, so a channel callback may call it inside its transaction; a rollback does not
     * take it back, so a listener re-reads the shares and lets a spurious signal pass.
     */
    readonly accepted: (threadId: ThreadId) => Effect.Effect<void>;
    /** Every `accepted` from the moment this returns. */
    readonly subscribe: Effect.Effect<Stream.Stream<ThreadId>, never, Scope.Scope>;
  }
>()("t3/fwai/relayMessages/share/ShareAcceptedSignal") {
  static readonly layer = Layer.merge(
    Layer.effect(
      ShareAcceptedSignal,
      Effect.gen(function* () {
        const accepted = yield* PubSub.unbounded<ThreadId>();
        return ShareAcceptedSignal.of({
          accepted: Effect.fn("ShareAcceptedSignal.accepted")(function* (threadId: ThreadId) {
            yield* PubSub.publish(accepted, threadId);
          }),
          subscribe: PubSub.subscribe(accepted).pipe(Effect.map(Stream.fromSubscription)),
        });
      }),
    ),
    ShareChannel.layer,
  );
}
