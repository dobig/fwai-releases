import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ChatBotStore from "./ChatBotStore.ts";

// fwai: a live group AI's thread lists in the client's "Group bot" folder, which the older settled
// pages never fill, so a snapshot that omits older settled threads keeps it, as it keeps pinned
// ones. A retired one shows as settled and pages in like any other.

const NONE: ReadonlySet<string> = new Set();

/** Threads a live (not removed, not invalid) group AI is bound to; empty without group chat. */
export const liveBotThreadIds: Effect.Effect<ReadonlySet<string>> = Effect.serviceOption(
  ChatBotStore.ChatBotStore,
).pipe(
  Effect.flatMap(
    Option.match({
      onNone: () => Effect.succeed(NONE),
      onSome: (store) =>
        store.bots.pipe(
          Effect.map(
            (bots) =>
              new Set(
                bots.flatMap((bot) =>
                  bot.status === "removed" || bot.status === "invalid" ? [] : [bot.threadId],
                ),
              ),
          ),
        ),
    }),
  ),
);
