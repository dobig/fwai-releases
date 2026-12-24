// fwai: what ClaudeAdapter does differently in fwai — gateway routing and attestation, restart
// after a 400, the `fwai-code` MCP names and the personal agent's read rules. The adapter only
// calls in here (`// fwai:` hooks); see docs/fwai/upstream.md.
import type {
  Settings as ClaudeSdkSettings,
  PermissionResult,
} from "@anthropic-ai/claude-agent-sdk";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import {
  FWAI_MCP_SERVER_NAME,
  FWAI_RUN_ON_LOCAL_TOOL,
  agentFacingMcpText,
} from "@t3tools/shared/fwaiMcpNames";
import { fromLenientJson } from "@t3tools/shared/schemaJson";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import { attestationRenewalDue } from "../../../fwaiGateway/attestationHeaders.ts";
import { attestClaudeSdkSettings } from "../../../fwaiGateway/claudeAttestation.ts";
import {
  claudeGatewaySettings,
  resolveFwaiGatewayRoute,
  withFwaiGatewayOverLaunchSettings,
  withFwaiGatewayProject,
} from "../../../fwaiGateway/FwaiGatewayRoute.ts";
import { fwaiGatewayProjectFor, isFwaiGatewayRouted } from "../../../fwaiGateway/routeEnv.ts";
import { agentWindowInstructions } from "../../../personalAgent/agentWindowInstructions.ts";

export { agentFacingMcpText };

/** The name the adapter registers the built-in MCP server under. */
export const MCP_SERVER_NAME = FWAI_MCP_SERVER_NAME;

/** fwai's read-only tools, pre-approved next to upstream's, all under agent-facing names. */
export const withReadOnlyMcpTools = (upstream: ReadonlyArray<string>): ReadonlyArray<string> =>
  [
    ...upstream,
    // The personal agent's own tools (#22); the MCP server refuses them to other threads.
    "mcp__t3-code__fwai_agent_colleagues",
    "mcp__t3-code__fwai_agent_inbox",
    "mcp__t3-code__fwai_agent_propose",
    "mcp__t3-code__fwai_agent_thread_list",
    "mcp__t3-code__fwai_agent_thread_read",
    "mcp__t3-code__fwai_agent_prior_request_read",
    "mcp__t3-code__secret_list", // vault entry names only
    // Reads the permission table: plan mode never asks before it.
    "mcp__t3-code__fwai_tool_permissions",
  ].map(agentFacingMcpText);

// The personal agent (#22) may read only the roots its owner granted.
const ReadOnlyRootsSandboxPolicy = Schema.Struct({
  type: Schema.Literal("readOnly"),
  access: Schema.Struct({
    type: Schema.Literal("restricted"),
    readableRoots: Schema.Array(Schema.String),
    /** Gitignore-style globs refused even inside the readable roots (credentials, keys). */
    deniedReadGlobs: Schema.optional(Schema.Array(Schema.String)),
  }),
});
const isReadOnlyRootsSandboxPolicy = Schema.is(ReadOnlyRootsSandboxPolicy);

/**
 * `Read(//abs/path/**)` for each granted root: Claude's rule for an absolute path; Glob and Grep
 * follow Read rules. Only for a read-only sandbox that does not allow global reads.
 */
export function readRulesForRoots(
  runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy,
  readOnlyTools: ReadonlyArray<string> | undefined,
): ReadonlyArray<string> | undefined {
  const sandbox = runtimePolicy.sandboxPolicy;
  if (readOnlyTools === undefined || sandbox === undefined) return undefined;
  if (!isReadOnlyRootsSandboxPolicy(sandbox)) return undefined;
  const rules = sandbox.access.readableRoots
    .filter((root) => root.startsWith("/"))
    .map((root) => `Read(/${root.replace(/\/+$/u, "")}/**)`);
  return rules.length === 0 ? undefined : rules;
}

/** Deny rules for the personal agent's refused globs; deny beats allow in Claude Code. */
export function deniedReadRules(
  runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy,
  readOnlyTools: ReadonlyArray<string> | undefined,
): { readonly disallowedTools?: ReadonlyArray<string> } {
  const sandbox = runtimePolicy.sandboxPolicy;
  if (readOnlyTools === undefined || sandbox === undefined) return {};
  if (!isReadOnlyRootsSandboxPolicy(sandbox)) return {};
  const globs = sandbox.access.deniedReadGlobs ?? [];
  return globs.length === 0 ? {} : { disallowedTools: globs.map((glob) => `Read(${glob})`) };
}

/**
 * A colleague's request never sees the owner's Claude auto memory. Claude keys it by the
 * working folder, which a request no longer shares with the agent window; turning it off also
 * keeps one colleague's request from leaving notes the next one would load. Flag settings rank
 * above the user's and the project's.
 */
function withoutAutoMemoryForRequests(
  sdkSettings: ClaudeSdkSettings | undefined,
  runtimePolicy: { readonly sandboxPolicy?: unknown },
): ClaudeSdkSettings | undefined {
  if (!isReadOnlyRootsSandboxPolicy(runtimePolicy.sandboxPolicy)) return sdkSettings;
  return { ...sdkSettings, autoMemoryEnabled: false };
}

/** Query options from the runtime query policy's deny rules. */
export const disallowedToolsOption = (policy: {
  readonly disallowedTools?: ReadonlyArray<string>;
}) => (policy.disallowedTools === undefined ? {} : { disallowedTools: policy.disallowedTools });

// A 400 can come from the CLI itself (e.g. one upgraded since it started); don't reuse it.
const replaceOnNextTurn = new WeakSet<object>();

/** Marks the live query for replacement when its turn ended on an API 400. */
export const noteTurnResult = (
  liveQuery: object,
  message: { readonly subtype: string; readonly api_error_status?: number | null },
) => {
  if (message.subtype === "success" && message.api_error_status === 400) {
    replaceOnNextTurn.add(liveQuery);
  }
};

export const replacePending = (liveQuery: object | null) =>
  liveQuery !== null && replaceOnNextTurn.has(liveQuery);

/** Replacing would kill background work; keep the process rather than refuse the turn. */
export const keepIfBackgroundWork = Effect.fnUntraced(function* <Q extends object, E, R>(
  liveQuery: Q | null,
  runsBackgroundWork: (liveQuery: Q) => Effect.Effect<boolean, E, R>,
) {
  if (liveQuery !== null && replacePending(liveQuery) && (yield* runsBackgroundWork(liveQuery))) {
    replaceOnNextTurn.delete(liveQuery);
  }
});

/** The adapter option for a routed instance: the gateway's endpoint and key helper. */
export const gatewayOptions = Effect.fn("FwaiClaudeAdapter.gatewayOptions")(function* (
  environment: NodeJS.ProcessEnv,
) {
  if (!isFwaiGatewayRouted(environment)) return {};
  const route = yield* resolveFwaiGatewayRoute();
  if (Option.isNone(route)) return {};
  return { sdkSettings: yield* claudeGatewaySettings(route.value) };
});

const decodeGatewaySettings = Schema.decodeUnknownEffect(
  fromLenientJson(
    Schema.StructWithRest(
      Schema.Struct({
        env: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
        apiKeyHelper: Schema.optionalKey(Schema.Unknown),
      }),
      [Schema.Record(Schema.String, Schema.Unknown)],
    ),
  ),
);

/**
 * One adapter session's gateway settings and X-FWAI-Attestation: `attest` puts the gateway
 * routing over a query's settings (they sit over the --settings launch argument) and signs them,
 * `opened` records the header the live query carries, `renewalDue` asks for a reopen.
 */
export const attestation = Effect.fnUntraced(function* <E, R>(
  adapter: {
    readonly fileSystem: FileSystem.FileSystem;
    readonly environment: NodeJS.ProcessEnv;
    readonly sdkSettings?: ClaudeSdkSettings | undefined;
  },
  settingsFilesByPrecedence: (cwd: string | null) => Effect.Effect<ReadonlyArray<string>, E, R>,
) {
  const input = {
    fileSystem: adapter.fileSystem,
    environment: adapter.environment,
    gatewaySettings: adapter.sdkSettings,
    settingsFilesByPrecedence,
  };
  const expiresAt = yield* Ref.make<number | null>(null);
  // The same files in the same order decide Claude's base URL and key helper.
  const attest = Effect.fn("ClaudeAdapter.attestQuerySettings")(function* (
    sdkSettings: ClaudeSdkSettings | undefined,
    turn: {
      readonly threadId: string;
      readonly runtimePolicy: { readonly cwd: string | null; readonly sandboxPolicy?: unknown };
      readonly appThread: { readonly fwaiGatewayProjectId?: string | null | undefined };
    },
    sessionId: string,
  ) {
    const layers = yield* Effect.forEach(
      yield* input.settingsFilesByPrecedence(turn.runtimePolicy.cwd),
      (settingsFile) =>
        input.fileSystem.readFileString(settingsFile).pipe(
          Effect.flatMap(decodeGatewaySettings),
          Effect.orElseSucceed(() => ({})),
        ),
    );
    return yield* attestClaudeSdkSettings({
      sdkSettings: withFwaiGatewayOverLaunchSettings(
        withoutAutoMemoryForRequests(sdkSettings, turn.runtimePolicy),
        input.gatewaySettings === undefined
          ? undefined
          : withFwaiGatewayProject(
              input.gatewaySettings,
              fwaiGatewayProjectFor(input.environment, turn.appThread.fwaiGatewayProjectId),
            ),
      ),
      layers,
      processEnv: input.environment,
      claims: { sid: sessionId, thr: turn.threadId },
    });
  });
  return {
    attest,
    /** The live query opened with these settings; renewal follows their header's expiry. */
    opened: (attested: { readonly expiresAtMs: number | null }) =>
      Ref.set(expiresAt, attested.expiresAtMs),
    renewalDue: Effect.gen(function* () {
      return attestationRenewalDue(yield* Ref.get(expiresAt), yield* Clock.currentTimeMillis);
    }),
  };
});

/**
 * The group schedule tools that change something, as Claude names them. In a group chat run they
 * need no approval from the bot's owner; `list_scheduled_tasks` is read-only and allowed anyway.
 */
const GROUP_SCHEDULE_WRITE_TOOLS: ReadonlyArray<string> = [
  agentFacingMcpText("mcp__t3-code__schedule_task"),
  agentFacingMcpText("mcp__t3-code__delete_scheduled_task"),
  // Asking the owner for permissions files a card and returns: never asked about itself (§7.2).
  agentFacingMcpText("mcp__t3-code__fwai_permission_request"),
];

/** A read-only sandbox's pre-approved T3 tools, plus the group schedule tools in a group run. */
export const withGroupScheduleTools = (
  allowed: ReadonlyArray<string>,
  input: { readonly approveGroupScheduleTools?: boolean | undefined },
): ReadonlyArray<string> =>
  input.approveGroupScheduleTools === true ? [...allowed, ...GROUP_SCHEDULE_WRITE_TOOLS] : allowed;

/** `run_on_local` as Claude names it. */
const RUN_ON_LOCAL_TOOL = `mcp__${FWAI_MCP_SERVER_NAME}__${FWAI_RUN_ON_LOCAL_TOOL}`;

/**
 * Plan mode and approval modes ask through `canUseTool`: a group run's schedule tools are allowed
 * there unless one of the user's own ask rules names them. So is `run_on_local` wherever the
 * turn is not in full access, because LocalExecService then asks for the command itself; in full
 * access, and with approvals off, Claude's own handling stays.
 */
export const allows = (
  turn: {
    readonly runtimePolicy: {
      readonly approveGroupScheduleTools?: boolean | undefined;
      readonly runtimeMode?: string | undefined;
      readonly approvalPolicy?: unknown;
    };
  },
  toolName: string,
  toolInput: Record<string, unknown>,
  options: { readonly matchedAskRule?: unknown; readonly toolUseID: string },
): PermissionResult | undefined => {
  if (options.matchedAskRule !== undefined) return undefined;
  const { runtimePolicy } = turn;
  const allowed =
    (runtimePolicy.approveGroupScheduleTools === true &&
      GROUP_SCHEDULE_WRITE_TOOLS.includes(toolName)) ||
    (toolName === RUN_ON_LOCAL_TOOL &&
      runtimePolicy.runtimeMode !== "full-access" &&
      runtimePolicy.approvalPolicy !== "never");
  return allowed
    ? { behavior: "allow", updatedInput: toolInput, toolUseID: options.toolUseID }
    : undefined;
};

/** The personal agent window's rules, appended to the system prompt when fwai's tools are there. */
export const agentWindowSystemPrompt = (input: {
  readonly fwaiThreadId?: string | undefined;
  readonly mcpServers?: Readonly<Record<string, unknown>> | undefined;
}): ReadonlyArray<string> => {
  const rules =
    input.mcpServers?.[MCP_SERVER_NAME] === undefined
      ? undefined
      : agentWindowInstructions(input.fwaiThreadId, { toolSearch: true });
  return rules === undefined ? [] : [rules];
};
