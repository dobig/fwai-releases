import { fwaiConfirmCardFixtureAtom } from "@t3tools/client-runtime/state/fwai-confirm-cards";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { appAtomRegistry } from "../../rpc/atomRegistry";
import { makeBlobScope } from "./chatBlobUrls";

// fwai: a dev server started with T3CODE_FWAI_CHAT_FIXTURE=1 shows the local chat fixture in place
// of the relay's chat, without an account. Each check is spelled out where it is used so a
// production build folds it to false and drops the fixture with its dynamic import.

export const FWAI_CHAT_FIXTURE =
  import.meta.env.DEV && import.meta.env.VITE_T3CODE_FWAI_CHAT_FIXTURE === "1";

export const layerWebChatFixture =
  import.meta.env.DEV && import.meta.env.VITE_T3CODE_FWAI_CHAT_FIXTURE === "1"
    ? Layer.unwrap(
        Effect.promise(() => import("@t3tools/client-runtime/fwai/chat-fixture")).pipe(
          Effect.map((fixture) => {
            const ownBotThread = fixtureOwnBotThread();
            // Planner's open request waits on these cards, in its environment and thread.
            appAtomRegistry.set(fwaiConfirmCardFixtureAtom, {
              environmentId: ownBotThread?.environmentId ?? "fixture-environment",
              cards: fixture.chatFixtureConfirmCards(
                Date.now(),
                ownBotThread?.threadId ?? "fixture-thread-planner",
              ),
            });
            return fixture.layerOverride({ attachmentScope: makeBlobScope(), ownBotThread });
          }),
        ),
      )
    : Layer.empty;

/**
 * localStorage `t3code:fwai-chat-fixture-bot-thread` = `<environmentId>/<threadId>` puts your own
 * fixture AI on that real thread, so its owner-only model shows.
 */
function fixtureOwnBotThread() {
  try {
    const [environmentId, threadId] =
      window.localStorage.getItem("t3code:fwai-chat-fixture-bot-thread")?.split("/") ?? [];
    return environmentId && threadId ? { environmentId, threadId } : undefined;
  } catch {
    return undefined;
  }
}
