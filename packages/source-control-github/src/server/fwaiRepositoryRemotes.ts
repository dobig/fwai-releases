// fwai: the checkout's remotes that repository resolution reads before every GitHub request,
// read once per repository and remote URL until git rewrites the repository's config.
import { repositoryConfigStamp, resolveRepositoryScope } from "@t3tools/shared/fwaiRepositoryScope";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type * as FileSystem from "effect/FileSystem";

// Global config and include files can add remotes without touching the repository's own files.
const REMOTES_TTL = Duration.minutes(5);
const CAPACITY = 256;

interface RepositoryRemotes {
  readonly remotes: string;
  readonly resolved: string;
}

interface Entry {
  readonly stamp: string;
  readonly readAtMs: number;
  readonly value: Deferred.Deferred<RepositoryRemotes>;
}

export const make = Effect.fnUntraced(function* () {
  const services = yield* Effect.context<FileSystem.FileSystem>();
  const entries = new Map<string, Entry>();

  return Effect.fnUntraced(function* (
    cwd: string,
    remoteUrl: string | undefined,
    read: Effect.Effect<RepositoryRemotes>,
  ) {
    // The registry binds the checkout's remote to every request; without it nothing is kept.
    if (remoteUrl === undefined) return yield* read;
    const scope = yield* resolveRepositoryScope(cwd).pipe(
      Effect.orElseSucceed(() => null),
      Effect.provideContext(services),
    );
    // Stamped before git reads the files, so a write in between changes the next comparison.
    const stamp =
      scope === null
        ? null
        : yield* repositoryConfigStamp(scope).pipe(Effect.provideContext(services));
    if (scope === null || stamp === null) return yield* read;
    const key = `${scope.key}\u0000${remoteUrl}`;
    const now = yield* Clock.currentTimeMillis;
    const current = entries.get(key);
    if (
      current !== undefined &&
      current.stamp === stamp &&
      now - current.readAtMs < Duration.toMillis(REMOTES_TTL)
    ) {
      // The read that answers is the first caller's; if that caller gave up, read again.
      return yield* Deferred.await(current.value).pipe(Effect.catchCause(() => read));
    }
    const entry: Entry = { stamp, readAtMs: now, value: Deferred.makeUnsafe() };
    entries.delete(key);
    if (entries.size >= CAPACITY) {
      const oldest = entries.keys().next().value;
      if (oldest !== undefined) entries.delete(oldest);
    }
    entries.set(key, entry);
    return yield* read.pipe(
      Effect.onExit((exit) =>
        Effect.suspend(() => {
          // A read that listed no remote (git failed, or none is set up yet) is not kept.
          if (
            (Exit.isFailure(exit) || exit.value.remotes.trim().length === 0) &&
            entries.get(key) === entry
          ) {
            entries.delete(key);
          }
          return Deferred.done(entry.value, exit);
        }),
      ),
    );
  });
});
