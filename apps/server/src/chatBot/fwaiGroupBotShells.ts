// fwai: a group AI's thread says so on its shell (`fwaiGroupBot`), so every client files it from
// the shell alone, from cache on its first frame, as it files a settled thread. The binding lives
// in ChatBotStore and changes after the thread exists; each change is written to the thread as an
// orchestration event, which every shell path (snapshot, stream, resume, pages, search) carries.
import { type ChatBot, CommandId, type FwaiGroupBotBinding, ThreadId } from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ChatBotStore from "./ChatBotStore.ts";

/** Every thread a group AI was ever bound to here: `live` while a live bot holds it. */
export function groupBotBindings(
  bots: ReadonlyArray<Pick<ChatBot, "threadId" | "status">>,
  recorded: ReadonlyArray<string>,
): ReadonlyMap<string, FwaiGroupBotBinding> {
  const bindings = new Map<string, FwaiGroupBotBinding>();
  for (const threadId of recorded) bindings.set(threadId, "retired");
  for (const bot of bots) {
    if (bot.status !== "removed" && bot.status !== "invalid") bindings.set(bot.threadId, "live");
    else if (!bindings.has(bot.threadId)) bindings.set(bot.threadId, "retired");
  }
  return bindings;
}

/** Writes each bound thread's binding to the thread where it differs. */
export const make = Effect.gen(function* () {
  const store = yield* ChatBotStore.ChatBotStore;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const random = yield* SecureRandom.SecureRandom;
  /** What each thread was last seen to carry, so a change reads only the threads it moved. */
  const known = new Map<string, FwaiGroupBotBinding>();

  const apply = Effect.fn("fwaiGroupBotShells.apply")(function* (
    threadId: string,
    binding: FwaiGroupBotBinding,
  ) {
    const shell = yield* orchestrator.getThreadShell(ThreadId.make(threadId));
    if (shell === null || shell.deletedAt !== null) return;
    if (shell.fwaiGroupBot !== binding) {
      const id = yield* random.uuidV4().pipe(Effect.orDie);
      yield* orchestrator.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make(`chat-bot:shell:${id}`),
        threadId: shell.id,
        fwaiGroupBot: binding,
      });
    }
    known.set(threadId, binding);
  });

  return Effect.fn("fwaiGroupBotShells.reconcile")(function* () {
    const bindings = groupBotBindings(yield* store.bots, yield* store.botThreadIds);
    for (const [threadId, binding] of bindings) {
      if (known.get(threadId) === binding) continue;
      yield* apply(threadId, binding).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Group AI thread binding not written", { threadId, cause }),
        ),
      );
    }
  });
});

/**
 * Writes the bindings when the server starts (threads bound before the field existed) and
 * whenever the store's bots change. Nothing here runs on a timer.
 */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const store = yield* ChatBotStore.ChatBotStore;
    const reconcile = yield* make;
    yield* store.changes.pipe(
      Stream.runForEach(() => reconcile()),
      Effect.catchCause((cause) => Effect.logWarning("Group AI binding stream ended", { cause })),
      Effect.forkScoped,
    );
  }),
);
