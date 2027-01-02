// fwai: keeps the X-FWAI-Attestation header of a running Claude process fresh. Claude Code reads
// ANTHROPIC_CUSTOM_HEADERS from its flag settings on every request, so a new header applies from
// the next one on, in the middle of a turn and with background work running.
import type { Settings as ClaudeSdkSettings } from "@anthropic-ai/claude-agent-sdk";
import { FWAI_ATTESTATION_HEADER } from "@t3tools/shared/fwaiGateway";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { ATTESTATION_RENEW_BEFORE_MS, mergeCustomHeaderLines } from "./attestationHeaders.ts";
import * as FwaiAttestation from "./FwaiAttestation.ts";

/** Timers stop while a laptop sleeps, so a wait is cut short to read the clock again. */
const LONGEST_WAIT_MS = 60_000;
const FAILURES_BEFORE_GIVING_UP = 3;

/**
 * Renews the header until interrupted. It gives up when the process no longer takes settings; the
 * session then restarts on its next turn, as it does for a provider without live renewal.
 */
export const keepClaudeAttestationFresh = Effect.fn("FwaiAttestation.keepClaudeFresh")(function* <
  E,
>(input: {
  /** The flag settings the query was opened with. */
  readonly settings: ClaudeSdkSettings | undefined;
  /** The header lines to keep, the user's included. */
  readonly headerLines: string;
  readonly expiresAtMs: number;
  readonly claims: FwaiAttestation.FwaiAttestationClaims;
  readonly apply: (settings: { readonly env: Record<string, string> }) => Effect.Effect<void, E>;
  readonly renewed: (expiresAtMs: number) => Effect.Effect<void>;
}) {
  const attestation = yield* Effect.serviceOption(FwaiAttestation.FwaiAttestation);
  if (Option.isNone(attestation)) return;
  let { expiresAtMs } = input;
  let failures = 0;
  while (true) {
    const dueInMs = expiresAtMs - ATTESTATION_RENEW_BEFORE_MS - (yield* Clock.currentTimeMillis);
    if (dueInMs > 0) {
      yield* Effect.sleep(Duration.millis(Math.min(dueInMs, LONGEST_WAIT_MS)));
      continue;
    }
    const signed = yield* attestation.value.sign(input.claims);
    // No usable key, or one that expires no later than the header: wait for its rotation.
    if (Option.isNone(signed) || signed.value.expiresAtMs <= expiresAtMs) {
      yield* Effect.sleep(Duration.millis(LONGEST_WAIT_MS));
      continue;
    }
    // Claude replaces the whole `env` of the flag settings, so all of it is sent again.
    const applied = yield* input
      .apply({
        env: {
          ...input.settings?.env,
          ANTHROPIC_CUSTOM_HEADERS: mergeCustomHeaderLines(input.headerLines, {
            [FWAI_ATTESTATION_HEADER]: signed.value.token,
          }),
        },
      })
      .pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );
    if (applied) {
      failures = 0;
      expiresAtMs = signed.value.expiresAtMs;
      yield* input.renewed(expiresAtMs);
    } else if (++failures >= FAILURES_BEFORE_GIVING_UP) {
      yield* Effect.logDebug("fwai attestation: the Claude process takes no new header");
      return;
    } else {
      yield* Effect.sleep(Duration.millis(LONGEST_WAIT_MS));
    }
  }
});

/**
 * Flag settings as the protocol log may keep them: no `env` value. Besides the header's token, a
 * user's `--settings` can put credentials there, which the log of the query's open leaves out too.
 */
export const loggableFlagSettings = <S extends object>(settings: S): S => {
  const env = (settings as { readonly env?: Readonly<Record<string, string>> | null }).env;
  return env == null
    ? settings
    : {
        ...settings,
        env: Object.fromEntries(Object.keys(env).map((name) => [name, "[redacted]"])),
      };
};
