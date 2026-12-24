// fwai: what CodexAdapter does differently in fwai — the fwai Gateway model provider, the quota
// project and X-FWAI-Attestation on every thread start, resume and fork, and the `fwai-code` MCP
// names. The adapter only calls in here (`// fwai:` hooks); see docs/fwai/upstream.md.
import * as McpProviderSession from "@t3tools/provider-core/server/mcpSession";
import {
  FWAI_MCP_SERVER_NAME,
  FWAI_RUN_ON_LOCAL_TOOL,
  agentMcpToolName,
} from "@t3tools/shared/fwaiMcpNames";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";

import { GROUP_SCHEDULE_TOOLS } from "../../../chatBot/groupScheduleTools.ts";
import { attestationRenewalDue } from "../../../fwaiGateway/attestationHeaders.ts";
import { attestCodexThreadConfig } from "../../../fwaiGateway/codexAttestation.ts";
import {
  CODEX_GATEWAY_PROVIDER_ID,
  FWAI_GATEWAY_PROJECT_ENV,
  isFwaiGatewayRouted,
} from "../../../fwaiGateway/routeEnv.ts";
import { agentWindowInstructions } from "../../../personalAgent/agentWindowInstructions.ts";

/** The names the adapter registers the built-in MCP server under. */
export const MCP_SERVER_NAME = FWAI_MCP_SERVER_NAME;
export const DIRECT_MCP_SERVER_NAME = `${FWAI_MCP_SERVER_NAME}-direct`;

/**
 * Per-tool approval modes for both registrations of fwai's server. `run_on_local` is approved on
 * Codex's side: LocalExecService asks the user itself, showing the command and the computer.
 * Codex reads `mcp_servers.<name>.tools.<tool>.approval_mode` ("approve" skips its MCP tool-call
 * approval); every other tool keeps Codex's default.
 */
export const OWN_TOOL_APPROVALS = {
  tools: {
    [FWAI_RUN_ON_LOCAL_TOOL]: { approval_mode: "approve" },
    // Reads the permission table only: a read-only sandbox never blocks it.
    [agentMcpToolName("fwai_tool_permissions")]: { approval_mode: "approve" },
  },
} as const;

/** Tool names as Codex sees them: agent-facing `fwai_code_*`. */
const agentToolNames = (tools: ReadonlyArray<string>) => tools.map(agentMcpToolName);

/** Upstream's direct-only tools under their agent-facing names. */
export const directOnlyToolNames = agentToolNames(McpProviderSession.CODEX_DIRECT_ONLY_T3_TOOLS);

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

const OWN_SERVERS: ReadonlySet<string> = new Set([MCP_SERVER_NAME, DIRECT_MCP_SERVER_NAME]);

const GROUP_SCHEDULE_AGENT_TOOLS: ReadonlySet<string> = new Set(
  // Asking the owner for permissions files a card and returns: never asked about itself (§7.2).
  agentToolNames([...GROUP_SCHEDULE_TOOLS, "fwai_permission_request"]),
);

/**
 * Codex's approval of one of fwai's group schedule tools in a group chat run: accepted once,
 * without asking the bot's owner. Only Codex's own MCP tool-call approval on fwai's server
 * qualifies; a question a T3 tool itself asks (`askApproval`) never comes here.
 */
export const answersItself = (
  ownRequest: unknown,
  turn: {
    readonly runtimePolicy: { readonly approveGroupScheduleTools?: boolean | undefined };
  },
  payload: { readonly mode: string; readonly serverName: string; readonly _meta?: unknown },
): boolean => {
  if (ownRequest !== undefined || turn.runtimePolicy.approveGroupScheduleTools !== true) {
    return false;
  }
  if (payload.mode !== "form" || !OWN_SERVERS.has(payload.serverName)) return false;
  const meta = payload._meta;
  if (typeof meta !== "object" || meta === null || Array.isArray(meta)) return false;
  const { codex_approval_kind: kind, tool_name: tool } = meta as Record<string, unknown>;
  return (
    kind === "mcp_tool_call" && typeof tool === "string" && GROUP_SCHEDULE_AGENT_TOOLS.has(tool)
  );
};

/**
 * The personal agent window's rules as their own context entry, so no entry passes Codex's
 * per-entry cap. Codex sends entries in key order, so the `z_` key puts them after T3 Code's
 * `t3_code_*` text, which would otherwise override them. Without fwai's tools they are left out.
 */
export const agentWindow = (input: {
  readonly fwaiThreadId?: string | undefined;
  readonly hasT3Mcp?: boolean | undefined;
}): Record<string, { readonly kind: "application"; readonly value: string }> => {
  const value =
    input.hasT3Mcp === true
      ? agentWindowInstructions(input.fwaiThreadId, { toolSearch: false })
      : undefined;
  return value === undefined ? {} : { z_fwai_agent_window: { kind: "application", value } };
};
