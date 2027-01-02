import { assert, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import { keepClaudeAttestationFresh, loggableFlagSettings } from "./claudeLiveRenewal.ts";
import * as FwaiAttestation from "./FwaiAttestation.ts";

const LIFETIME_MS = 4 * 60 * 60 * 1000;

const run = Effect.fn("test.run")(function* (
  apply: (call: number) => Effect.Effect<void, string>,
  options: { readonly expiresAtMs?: number; readonly signsFromMs?: number } = {},
) {
  const applied: Array<Record<string, string>> = [];
  const renewed: Array<number> = [];
  let calls = 0;
  yield* keepClaudeAttestationFresh({
    headerLines: "X-Team: a",
    settings: {
      env: {
        ANTHROPIC_BASE_URL: "https://api.fwaii.com",
        ANTHROPIC_CUSTOM_HEADERS: "X-Team: a\nX-FWAI-Attestation: at-0",
      },
    },
    expiresAtMs: options.expiresAtMs ?? LIFETIME_MS,
    claims: { sid: "s", thr: "t" },
    apply: ({ env }) =>
      Effect.suspend(() => apply(calls++)).pipe(
        Effect.andThen(Effect.sync(() => applied.push(env))),
      ),
    renewed: (expiresAtMs) => Effect.sync(() => void renewed.push(expiresAtMs)),
  }).pipe(
    Effect.provideService(FwaiAttestation.FwaiAttestation, {
      registration: () => Effect.succeed(null),
      report: () => Effect.void,
      sign: () =>
        Clock.currentTimeMillis.pipe(
          Effect.flatMap((now) =>
            now < (options.signsFromMs ?? 0)
              ? Effect.succeedNone
              : Effect.succeedSome({ token: `at-${now / 60_000}`, expiresAtMs: now + LIFETIME_MS }),
          ),
        ),
    }),
    Effect.forkScoped,
  );
  return { applied, renewed, calls: () => calls };
});

it.effect("sends the whole env with a fresh header before each expiry", () =>
  Effect.gen(function* () {
    const { applied, renewed } = yield* run(() => Effect.void);
    yield* TestClock.adjust(Duration.minutes(209));
    assert.lengthOf(applied, 0);
    yield* TestClock.adjust(Duration.minutes(1));
    assert.deepEqual(applied, [
      {
        ANTHROPIC_BASE_URL: "https://api.fwaii.com",
        ANTHROPIC_CUSTOM_HEADERS: "X-Team: a\nX-FWAI-Attestation: at-210",
      },
    ]);
    yield* TestClock.adjust(Duration.minutes(210));
    assert.lengthOf(applied, 2);
    assert.deepEqual(renewed, [210 * 60_000 + LIFETIME_MS, 420 * 60_000 + LIFETIME_MS]);
  }),
);

it.effect("retries a failed update and stops when the process takes none", () =>
  Effect.gen(function* () {
    const once = yield* run((call) => (call === 0 ? Effect.fail("busy") : Effect.void));
    const never = yield* run(() => Effect.fail("closed"));
    yield* TestClock.adjust(Duration.minutes(230));
    assert.lengthOf(once.applied, 1);
    assert.equal(never.calls(), 3);
  }),
);

it.effect("signs a process opened without a header once a key is registered", () =>
  Effect.gen(function* () {
    const { applied } = yield* run(() => Effect.void, { expiresAtMs: 0, signsFromMs: 5 * 60_000 });
    yield* TestClock.adjust(Duration.minutes(4));
    assert.lengthOf(applied, 0);
    yield* TestClock.adjust(Duration.minutes(1));
    assert.equal(applied[0]?.ANTHROPIC_CUSTOM_HEADERS, "X-Team: a\nX-FWAI-Attestation: at-5");
  }),
);

it("keeps the token and the user's env credentials out of logged settings", () => {
  const logged = loggableFlagSettings({
    env: { ANTHROPIC_CUSTOM_HEADERS: "X-FWAI-Attestation: at-1", ANTHROPIC_AUTH_TOKEN: "sk-user" },
  });
  assert.notInclude(JSON.stringify(logged), "at-1");
  assert.notInclude(JSON.stringify(logged), "sk-user");
  assert.deepEqual(Object.keys(logged.env), ["ANTHROPIC_CUSTOM_HEADERS", "ANTHROPIC_AUTH_TOKEN"]);
});
