// fwai: one at a time per key, in arrival order; a key's lock is dropped once nobody holds or
// waits for it.
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";

export const makeSerialLocks = () => {
  const locks = new Map<string, { readonly semaphore: Semaphore.Semaphore; users: number }>();
  return <A, E, R>(key: string, effect: Effect.Effect<A, E, R>) =>
    Effect.suspend(() => {
      let lock = locks.get(key);
      if (lock === undefined) {
        lock = { semaphore: Semaphore.makeUnsafe(1), users: 0 };
        locks.set(key, lock);
      }
      const held = lock;
      held.users++;
      return held.semaphore.withPermit(effect).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            held.users--;
            if (held.users === 0 && locks.get(key) === held) locks.delete(key);
          }),
        ),
      );
    });
};
