import { fwaiConfirmCardFixtureAtom } from "@t3tools/client-runtime/state/fwai-confirm-cards";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { appAtomRegistry } from "../../state/atom-registry";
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
            // `…_SHARED_THREAD` points Alice's share at a real thread, `…_SYNC=legacy` makes the
            // relay an older one, `…_OFFLINE_AFTER=<seconds>` makes decisions and contact and
            // group changes find no network then, `…_MANAGEMENT=unanswered` makes those changes
            // never hear back.
            const offlineAfter = Number(
              process.env.EXPO_PUBLIC_T3CODE_FWAI_CHAT_FIXTURE_OFFLINE_AFTER || Number.NaN,
            );
            return fixture.layerOverride({
              attachmentScope: makeTempScope(),
              ownBotThread,
              managementUnanswered:
                process.env.EXPO_PUBLIC_T3CODE_FWAI_CHAT_FIXTURE_MANAGEMENT === "unanswered",
              personalAgent: {
                sharedThread: fixtureThread(
                  process.env.EXPO_PUBLIC_T3CODE_FWAI_CHAT_FIXTURE_SHARED_THREAD,
                ),
                sync:
                  process.env.EXPO_PUBLIC_T3CODE_FWAI_CHAT_FIXTURE_SYNC === "legacy"
                    ? "legacy"
                    : "channel",
                offlineAfterSeconds: Number.isFinite(offlineAfter) ? offlineAfter : undefined,
              },
            });
          }),
        ),
      )
    : Layer.empty;

/**
 * EXPO_PUBLIC_T3CODE_FWAI_CHAT_FIXTURE_BOT_THREAD = `<environmentId>/<threadId>` puts your own
 * fixture AI on that real thread, so its owner-only model shows.
 */
function fixtureOwnBotThread() {
  return fixtureThread(process.env.EXPO_PUBLIC_T3CODE_FWAI_CHAT_FIXTURE_BOT_THREAD);
}

/** `<environmentId>/<threadId>`. */
function fixtureThread(value: string | undefined) {
  const [environmentId, threadId] = value?.split("/") ?? [];
  return environmentId && threadId ? { environmentId, threadId } : undefined;
}
