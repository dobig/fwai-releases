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
            return fixture.layerOverride({
              attachmentScope: makeBlobScope(),
              ownBotThread,
              managementUnanswered:
                fixtureSetting("t3code:fwai-chat-fixture-management") === "unanswered",
              // The browser going offline: every chat operation and change finds no network.
              online: Effect.sync(() => navigator.onLine),
              // Alice's share points at this real thread; `legacy` makes the relay an older one.
              personalAgent: {
                sharedThread: fixtureThread("t3code:fwai-chat-fixture-shared-thread"),
                sync:
                  fixtureSetting("t3code:fwai-chat-fixture-sync") === "legacy"
                    ? "legacy"
                    : "channel",
              },
            });
          }),
        ),
      )
    : Layer.empty;

/**
 * localStorage `t3code:fwai-chat-fixture-bot-thread` = `<environmentId>/<threadId>` puts your own
 * fixture AI on that real thread, so its owner-only model shows.
 */
function fixtureOwnBotThread() {
  return fixtureThread("t3code:fwai-chat-fixture-bot-thread");
}

/** localStorage `key` = `<environmentId>/<threadId>`. */
function fixtureThread(key: string) {
  const [environmentId, threadId] = fixtureSetting(key)?.split("/") ?? [];
  return environmentId && threadId ? { environmentId, threadId } : undefined;
}

function fixtureSetting(key: string) {
  try {
    return window.localStorage.getItem(key) ?? undefined;
  } catch {
    return undefined;
  }
}
