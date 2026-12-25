import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { makeTempScope } from "./chatTempFiles";

// fwai: Metro started with EXPO_PUBLIC_T3CODE_FWAI_CHAT_FIXTURE=1 shows the local chat fixture in
// place of the relay's chat, without an account. Each check is spelled out where it is used so a
// release bundle folds it to false and drops the fixture with its dynamic import.

export const FWAI_CHAT_FIXTURE =
  __DEV__ && process.env.EXPO_PUBLIC_T3CODE_FWAI_CHAT_FIXTURE === "1";

export const layerMobileChatFixture =
  __DEV__ && process.env.EXPO_PUBLIC_T3CODE_FWAI_CHAT_FIXTURE === "1"
    ? Layer.unwrap(
        Effect.promise(() => import("@t3tools/client-runtime/fwai/chat-fixture")).pipe(
          Effect.map((fixture) =>
            fixture.layerOverride({
              attachmentScope: makeTempScope(),
              ownBotThread: fixtureOwnBotThread(),
            }),
          ),
        ),
      )
    : Layer.empty;

/**
 * EXPO_PUBLIC_T3CODE_FWAI_CHAT_FIXTURE_BOT_THREAD = `<environmentId>/<threadId>` puts your own
 * fixture AI on that real thread, so its owner-only model shows.
 */
function fixtureOwnBotThread() {
  const [environmentId, threadId] =
    process.env.EXPO_PUBLIC_T3CODE_FWAI_CHAT_FIXTURE_BOT_THREAD?.split("/") ?? [];
  return environmentId && threadId ? { environmentId, threadId } : undefined;
}
