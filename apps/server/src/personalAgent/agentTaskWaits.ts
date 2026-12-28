// fwai: how often the personal agent's window hears that a task waits for its user: once while the
// task waits, however many requests it makes meanwhile. In memory, as live requests end with the
// server.
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";

/**
 * After the user answered a request they were told of, they are at the cards: the task's next ones
 * bring no message unless one still waits this long after.
 */
export const TASK_WAIT_QUIET = Duration.minutes(5);

interface Waiting {
  /** The request the user was told of, while it is open. */
  told: string | null;
  quiet: boolean;
  readonly open: Map<string, Effect.Effect<boolean>>;
}

export interface TaskWaits {
  /** A request only the user may answer; `tell` runs now, later or never, and says if it told. */
  readonly asked: (
    threadId: string,
    requestId: string,
    tell: Effect.Effect<boolean>,
  ) => Effect.Effect<void>;
  readonly settled: (threadId: string, requestId: string) => Effect.Effect<void>;
}

export const makeTaskWaits = Effect.gen(function* () {
  const timers = yield* FiberMap.make<string>();
  const waiting = new Map<string, Waiting>();

  const tellNewest = Effect.fnUntraced(function* (entry: Waiting) {
    const newest = [...entry.open].at(-1);
    if (newest === undefined) return;
    // Set before it is sent, so another request meanwhile is not told as well.
    entry.told = newest[0];
    if (!(yield* newest[1]) && entry.told === newest[0]) entry.told = null;
  });

  return {
    asked: Effect.fnUntraced(function* (threadId, requestId, tell) {
      const entry = waiting.get(threadId) ?? { told: null, quiet: false, open: new Map() };
      waiting.set(threadId, entry);
      entry.open.set(requestId, tell);
      if (entry.told === null && !entry.quiet) yield* tellNewest(entry);
    }),
    settled: Effect.fnUntraced(function* (threadId, requestId) {
      const entry = waiting.get(threadId);
      if (entry === undefined) return;
      entry.open.delete(requestId);
      if (entry.told !== requestId) return;
      entry.told = null;
      entry.quiet = true;
      yield* Effect.sleep(TASK_WAIT_QUIET).pipe(
        Effect.andThen(
          Effect.suspend(() => {
            entry.quiet = false;
            if (entry.open.size > 0) return tellNewest(entry);
            waiting.delete(threadId);
            return Effect.void;
          }),
        ),
        FiberMap.run(timers, threadId),
      );
    }),
  } satisfies TaskWaits;
});
