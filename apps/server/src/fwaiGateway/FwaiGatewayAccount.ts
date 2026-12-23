// fwai: fwai Gateway as Settings → fwai Gateway runs it on this environment, for the
// `fwai_gateway` tool: the connection, routing switches and the default quota project. The
// owner's quota and colleagues are account reads; the owner's app makes them, not this server.
import type { FwaiGatewayStatus, ServerSettingsPatch } from "@t3tools/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ServerSettings from "../serverSettings.ts";
import * as FwaiGatewayAuth from "./FwaiGatewayAuth.ts";

export class FwaiGatewayAccountError extends Schema.TaggedError<FwaiGatewayAccountError>()(
  "FwaiGatewayAccountError",
  {
    /** `invalid`: the request; else `failed`. */
    reason: Schema.Literals(["invalid", "failed"]),
    detail: Schema.String,
  },
) {
  override get message(): string {
    return this.detail;
  }
}

const failedWith = (error: { readonly message: string }) =>
  new FwaiGatewayAccountError({ reason: "failed", detail: error.message });

const readSettings = Effect.flatMap(
  ServerSettings.ServerSettingsService,
  (settings) => settings.getSettings,
).pipe(Effect.mapError(failedWith));

const currentState = Effect.gen(function* () {
  const auth = yield* FwaiGatewayAuth.FwaiGatewayAuth;
  return Option.getOrElse(yield* Stream.runHead(auth.state), () => ({
    status: "signed-out" as const,
  }));
});

export const status = Effect.fn("FwaiGatewayAccount.status")(function* () {
  const connection = yield* currentState;
  const settings = yield* readSettings;
  const on = settings.fwaiGatewayEnabled && connection.status === "connected";
  return {
    // The device code is the owner's app's to approve; the agent only hears a sign-in is waiting.
    connection:
      connection.status === "pending"
        ? { status: "pending" as const, expiresAt: connection.expiresAt }
        : connection,
    routing: {
      enabled: settings.fwaiGatewayEnabled,
      claude: settings.fwaiGatewayClaude,
      codex: settings.fwaiGatewayCodex,
    },
    routes: { claude: on && settings.fwaiGatewayClaude, codex: on && settings.fwaiGatewayCodex },
    projectId: settings.fwaiGatewayProjectId,
  } satisfies FwaiGatewayStatus;
});

const updateSettings = (patch: ServerSettingsPatch) =>
  Effect.flatMap(ServerSettings.ServerSettingsService, (settings) =>
    settings.updateSettings(patch),
  ).pipe(Effect.mapError(failedWith));

/** How long `connect` waits for the gateway to hand over the token once the code is approved. */
const CONNECT_WAIT = Duration.seconds(20);

/**
 * Turns routing on. Already signed in, that is the setting alone; otherwise it starts the
 * environment's device sign-in and `approve` approves its code with the owner's account (their
 * app does it, as its Settings switch does), and the server turns routing on itself once it holds a
 * token. Answers the status once connected, or as it stands after a short wait.
 */
export const connect = Effect.fn("FwaiGatewayAccount.connect")(function* <E, R>(
  approve: (userCode: string) => Effect.Effect<void, E, R>,
) {
  if ((yield* currentState).status === "connected") {
    yield* updateSettings({ fwaiGatewayEnabled: true });
    return yield* status();
  }
  const auth = yield* FwaiGatewayAuth.FwaiGatewayAuth;
  const { userCode } = yield* auth.connect.pipe(Effect.mapError(failedWith));
  // As Settings' switch: a code no one approves would leave the sign-in waiting until it expires.
  yield* approve(userCode).pipe(
    Effect.onError(() =>
      currentState.pipe(
        Effect.flatMap((state) =>
          state.status === "pending" ? auth.disconnect.pipe(Effect.ignore) : Effect.void,
        ),
      ),
    ),
  );
  yield* auth.state.pipe(
    Stream.filter((state) => state.status !== "pending"),
    Stream.runHead,
    Effect.timeoutOption(CONNECT_WAIT),
  );
  return yield* status();
});

/** Signs the environment's gateway session out and turns routing off. */
export const disconnect = Effect.fn("FwaiGatewayAccount.disconnect")(function* () {
  const auth = yield* FwaiGatewayAuth.FwaiGatewayAuth;
  yield* auth.disconnect.pipe(Effect.mapError(failedWith));
  return yield* status();
});

export const setRouting = Effect.fn("FwaiGatewayAccount.setRouting")(function* (routing: {
  readonly enabled?: boolean | undefined;
  readonly claude?: boolean | undefined;
  readonly codex?: boolean | undefined;
}) {
  if (routing.enabled === true && (yield* currentState).status !== "connected") {
    return yield* new FwaiGatewayAccountError({
      reason: "invalid",
      detail: "fwai Gateway is not connected on this environment; use `connect` to turn it on.",
    });
  }
  const patch: { -readonly [K in keyof ServerSettingsPatch]: ServerSettingsPatch[K] } = {};
  if (routing.enabled !== undefined) patch.fwaiGatewayEnabled = routing.enabled;
  if (routing.claude !== undefined) patch.fwaiGatewayClaude = routing.claude;
  if (routing.codex !== undefined) patch.fwaiGatewayCodex = routing.codex;
  if (Object.keys(patch).length === 0) {
    return yield* new FwaiGatewayAccountError({
      reason: "invalid",
      detail: "`set_routing` needs `routing` with `enabled`, `claude` or `codex`.",
    });
  }
  yield* updateSettings(patch);
  return yield* status();
});

export const setProject = Effect.fn("FwaiGatewayAccount.setProject")(function* (
  projectId: string | null,
) {
  yield* updateSettings({ fwaiGatewayProjectId: projectId });
  return yield* status();
});
