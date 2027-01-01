import { describe, expect, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import { RELAY_SHARE_VERSION_MAX, RelayThreadGrantSyncRequest } from "@t3tools/contracts/relay";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";

import { makeRelayGrantVersions } from "./relayGrantVersions.ts";

const a = ThreadId.make("thread-a");
const b = ThreadId.make("thread-b");
const decodeRequest = Schema.decodeEffect(RelayThreadGrantSyncRequest);

describe("RelayGrantVersions", () => {
  it.effect("a slow read holds up later reads of its own thread only", () =>
    Effect.gen(function* () {
      const versions = makeRelayGrantVersions();
      const release = yield* Deferred.make<void>();
      const slow = yield* versions
        .read(a, Deferred.await(release).pipe(Effect.as("old")))
        .pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      const other = yield* versions.read(b, Effect.succeed("other"));
      const later = yield* versions.read(a, Effect.succeed("new")).pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      yield* Deferred.succeed(release, undefined);
      const first = yield* Fiber.join(slow);
      const second = yield* Fiber.join(later);
      expect(other.version).toBeLessThan(first.version);
      // The same thread's later read is stamped after the slow one ends: above it.
      expect(second.version).toBeGreaterThan(first.version);
    }),
  );

  it.effect("goes above what the relay holds, and above an earlier process's queued values", () =>
    Effect.gen(function* () {
      const versions = makeRelayGrantVersions(40);
      expect((yield* versions.read(a, Effect.void)).version).toBe(41);
      expect(versions.behind(a, 41)).toBe(false);
      expect(versions.behind(a, 90)).toBe(true);
      expect(versions.behind(b, 1)).toBe(true);
      yield* versions.raise(90);
      expect((yield* versions.read(a, Effect.void)).version).toBe(91);
    }),
  );

  it.effect(
    "a relay holding past the cap never makes a push its own contract refuses, nor a resend loop",
    () =>
      Effect.gen(function* () {
        const versions = makeRelayGrantVersions();
        yield* versions.raise(RELAY_SHARE_VERSION_MAX + 7);
        for (const _ of [1, 2]) {
          const { version } = yield* versions.read(a, Effect.void);
          expect(version).toBe(RELAY_SHARE_VERSION_MAX);
          yield* decodeRequest({ title: "", shares: [], version });
        }
        expect(versions.behind(a, RELAY_SHARE_VERSION_MAX + 7)).toBe(false);
      }),
  );
});
