// fwai: what CodexAdapterV2 does differently in fwai — the fwai Gateway model provider, the quota
// project and X-FWAI-Attestation on every thread start, resume and fork, and the `fwai-code` MCP
// names. The adapter only calls in here (`// fwai:` hooks); see docs/fwai/upstream.md.
import { FWAI_MCP_SERVER_NAME, agentMcpToolName } from "@t3tools/shared/fwaiMcpNames";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";

import { attestationRenewalDue } from "../../../fwaiGateway/attestationHeaders.ts";
import { attestCodexThreadConfig } from "../../../fwaiGateway/codexAttestation.ts";
import {
  CODEX_GATEWAY_PROVIDER_ID,
  FWAI_GATEWAY_PROJECT_ENV,
  isFwaiGatewayRouted,
} from "../../../fwaiGateway/routeEnv.ts";

/** The names the adapter registers the built-in MCP server under. */
export const MCP_SERVER_NAME = FWAI_MCP_SERVER_NAME;
export const DIRECT_MCP_SERVER_NAME = `${FWAI_MCP_SERVER_NAME}-direct`;

/** Tool names as Codex sees them: agent-facing `fwai_code_*`. */
export const agentToolNames = (tools: ReadonlyArray<string>) => tools.map(agentMcpToolName);

/**
 * The app-server's environment, with the thread's quota project for the fwai Gateway provider's
 * env_http_headers (every other provider ignores it).
 */
export const withGatewayProject =
  <O extends { readonly environment: NodeJS.ProcessEnv }, R>(
    input: { readonly fwaiGatewayProjectId?: string | undefined },
    open: (options: O) => R,
  ) =>
  (options: O): R =>
    open(
      input.fwaiGatewayProjectId === undefined
        ? options
        : {
            ...options,
            environment: {
              ...options.environment,
              [FWAI_GATEWAY_PROJECT_ENV]: input.fwaiGatewayProjectId,
            },
          },
    );

/**
 * A new thread starts on the gateway provider while routing is on; resume keeps the provider the
 * thread started with. Managed runtimes (resolveRuntime) launch without the gateway provider.
 */
export const gatewayModelProvider = (adapter: {
  readonly environment: NodeJS.ProcessEnv;
  readonly resolveRuntime?: unknown;
}) =>
  isFwaiGatewayRouted(adapter.environment) && adapter.resolveRuntime === undefined
    ? { modelProvider: CODEX_GATEWAY_PROVIDER_ID }
    : {};

/** The model provider a thread runs on, kept on the provider thread. */
export const providerThreadMetadata = (modelProviderId: string | undefined) =>
  modelProviderId ? { nativeMetadata: { modelProviderId } } : {};

/**
 * One app-server process's attestation: `thread` signs the config for a thread start, resume or
 * fork (`sid` the native thread, `thr` the app thread), and `renewalDue` asks for a restart once
 * the earliest header a thread in this process was loaded with nears expiry.
 */
export const attestation = Effect.fnUntraced(function* <E1, E2>(
  ensureInitialized: Effect.Effect<unknown, E1>,
  client: {
    readonly request: (
      method: "config/read",
      params: { readonly includeLayers: boolean; readonly cwd?: string },
    ) => Effect.Effect<{ readonly config: Readonly<Record<string, unknown>> }, E2>;
  },
) {
  const expiresAt = yield* Ref.make<number | null>(null);
  const thread = (
    cwd: string | null | undefined,
    sid: string | undefined,
    thr: string | null | undefined,
  ) =>
    attestCodexThreadConfig(
      ensureInitialized.pipe(
        Effect.andThen(
          client.request("config/read", { includeLayers: false, ...(cwd == null ? {} : { cwd }) }),
        ),
        Effect.map((response) => response.config),
      ),
      { ...(sid === undefined ? {} : { sid }), ...(thr == null ? {} : { thr }) },
    ).pipe(
      Effect.tap(({ expiresAtMs }) =>
        expiresAtMs === null
          ? Effect.void
          : Ref.update(expiresAt, (current) =>
              current === null ? expiresAtMs : Math.min(current, expiresAtMs),
            ),
      ),
      Effect.map(({ config }) => config),
    );
  return {
    /** Signs for a thread whose input carries the runtime policy (its cwd picks the config). */
    of: (
      input: {
        readonly runtimePolicy?: { readonly cwd?: string | null | undefined } | undefined;
      },
      sid: string | undefined,
      thr: string | null | undefined,
    ) => thread(input.runtimePolicy?.cwd, sid, thr),
    renewalDue: Effect.gen(function* () {
      return attestationRenewalDue(yield* Ref.get(expiresAt), yield* Clock.currentTimeMillis);
    }),
  };
});
