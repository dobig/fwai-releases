// fwai: what ClaudeAdapter does differently in fwai — gateway routing and attestation, restart
// after a 400, the `fwai-code` MCP names and the personal agent's read rules. The adapter only
// calls in here (`// fwai:` hooks); see docs/fwai/upstream.md.
import type {
  HookCallback,
  HookCallbackMatcher,
  HookEvent,
  Settings as ClaudeSdkSettings,
  PermissionResult,
} from "@anthropic-ai/claude-agent-sdk";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import {
  FWAI_MCP_SERVER_NAME,
  FWAI_RUN_ON_LOCAL_TOOL,
  agentFacingMcpText,
  agentMcpToolName,
} from "@t3tools/shared/fwaiMcpNames";
import { askedSkill, skillReason } from "@t3tools/shared/fwaiSkillApproval";
import { fromLenientJson } from "@t3tools/shared/schemaJson";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import { attestationRenewalDue, renewableExpiry } from "../../../fwaiGateway/attestationHeaders.ts";
import { attestClaudeSdkSettings } from "../../../fwaiGateway/claudeAttestation.ts";
import {
  keepClaudeAttestationFresh,
  loggableFlagSettings,
} from "../../../fwaiGateway/claudeLiveRenewal.ts";
import {
  claudeGatewaySettings,
  resolveFwaiGatewayRoute,
  withFwaiGatewayOverLaunchSettings,
  withFwaiGatewayProject,
} from "../../../fwaiGateway/FwaiGatewayRoute.ts";
import { fwaiGatewayProjectFor, isFwaiGatewayRouted } from "../../../fwaiGateway/routeEnv.ts";
import {
  agentWindowInstructions,
  agentWindowJobInstructions,
} from "../../../personalAgent/agentWindowInstructions.ts";
import { jobsLive } from "../../../personalAgent/jobs/jobsLive.ts";
import { checkUnread, isJobThread } from "../../../personalAgent/jobs/jobWordsSent.ts";
import { isAgentWindowThreadId } from "../../../personalAgent/personalAgentPolicy.ts";
import { pluginToolsRevision } from "../../../fwai/plugins/tools/pluginToolsRevision.ts";

export { agentFacingMcpText, loggableFlagSettings };

/** The name the adapter registers the built-in MCP server under. */
export const MCP_SERVER_NAME = FWAI_MCP_SERVER_NAME;

/** Upstream's read-only tools that write in fwai: `t3_worktree_status` adds a repository. */
const WRITING_UPSTREAM_TOOLS: ReadonlySet<string> = new Set(["mcp__t3-code__t3_worktree_status"]);

/** fwai's read-only tools, pre-approved next to upstream's, all under agent-facing names. */
export const withReadOnlyMcpTools = (upstream: ReadonlyArray<string>): ReadonlyArray<string> =>
  [
    ...upstream.filter((tool) => !WRITING_UPSTREAM_TOOLS.has(tool)),
    // The personal agent's own tools (#22); the MCP server refuses them to other threads.
    "mcp__t3-code__fwai_agent_colleagues",
    "mcp__t3-code__fwai_agent_inbox",
    "mcp__t3-code__fwai_agent_propose",
    "mcp__t3-code__fwai_agent_thread_list",
    "mcp__t3-code__fwai_agent_thread_read",
    "mcp__t3-code__fwai_agent_prior_request_read",
    "mcp__t3-code__fwai_agent_work_start",
    "mcp__t3-code__secret_list", // vault entry names only
    // Reads the permission table: plan mode never asks before it.
    "mcp__t3-code__fwai_tool_permissions",
    // A plugin's read-only tool; fwai's mode gate decides it.
    "mcp__t3-code__fwai_plugin_query",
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
 * `opened` keeps the live query's header fresh, `renewalDue` asks for a reopen where that failed.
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
  const renewal = yield* Ref.make<Fiber.Fiber<void> | null>(null);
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
    const claims = { sid: sessionId, thr: turn.threadId };
    const attested = yield* attestClaudeSdkSettings({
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
      claims,
    });
    return { ...attested, claims };
  });
  return {
    attest,
    /** The live query opened with these settings; it replaces the one renewed before. */
    opened: Effect.fn("ClaudeAdapter.attestationOpened")(function* <E2>(
      attested: Effect.Success<ReturnType<typeof attest>>,
      // As the query got them: the adapter adds env of its own after `attest`.
      settings: string | ClaudeSdkSettings | undefined,
      query: {
        readonly applyFlagSettings: (settings: {
          readonly env: Record<string, string>;
        }) => Effect.Effect<void, E2>;
      },
      sessionScope: Scope.Scope,
    ) {
      const replaced = yield* Ref.getAndSet(renewal, null);
      if (replaced !== null) yield* Fiber.interrupt(replaced);
      yield* Ref.set(expiresAt, attested.expiresAtMs);
      if (attested.renew === undefined || typeof settings === "string") return;
      let lastRenewedMs: number | null = null;
      const fiber = yield* keepClaudeAttestationFresh({
        settings,
        ...attested.renew,
        claims: attested.claims,
        apply: query.applyFlagSettings,
        // As at open: a header inside the renewal window would restart the idle process.
        renewed: (expiresAtMs) =>
          Clock.currentTimeMillis.pipe(
            Effect.flatMap((nowMs) => {
              lastRenewedMs = expiresAtMs;
              return Ref.set(expiresAt, renewableExpiry(expiresAtMs, nowMs));
            }),
          ),
      }).pipe(
        // Given up: only a restart renews the header now, so the next turn must see its expiry.
        Effect.andThen(
          Effect.suspend(() =>
            lastRenewedMs === null ? Effect.void : Ref.set(expiresAt, lastRenewedMs),
          ),
        ),
        Effect.forkIn(sessionScope),
      );
      yield* Ref.set(renewal, fiber);
    }),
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

/** The plugin tools as Claude names them: fwai's server decides them, so Claude never asks. */
const PLUGIN_TOOLS: ReadonlyArray<string> = ["fwai_plugin_query", "fwai_plugin_call"].map(
  (tool) => `mcp__${FWAI_MCP_SERVER_NAME}__${agentMcpToolName(tool)}`,
);

/**
 * What `canUseTool` allows unless one of the user's own ask rules names it: the plugin tools (fwai's
 * mode gate decides them), a group run's schedule tools, and `run_on_local` outside full access and
 * with approvals on, since LocalExecService then asks for the command itself.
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
    PLUGIN_TOOLS.includes(toolName) ||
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
  const jobs = rules === undefined ? undefined : agentWindowJobInstructions(input.fwaiThreadId);
  return [rules, jobs].filter((text) => text !== undefined);
};

/**
 * The calls of a job's agent wait for what the user has just written. Added to whatever hooks the
 * query has, none included.
 */
export const addUnreadHook = (
  options: { hooks?: Partial<Record<HookEvent, Array<HookCallbackMatcher>>> },
  input: { readonly fwaiThreadId?: string | undefined },
): void => {
  const threadId = input.fwaiThreadId;
  if (threadId === undefined || !jobsLive()) return;
  if (isAgentWindowThreadId(threadId) || !isJobThread(threadId)) return;
  const ask: HookCallback = (call) => {
    const reason =
      call.hook_event_name === "PreToolUse" ? checkUnread(threadId, call.tool_name) : null;
    return Promise.resolve(
      reason === null
        ? {}
        : {
            hookSpecificOutput: {
              hookEventName: "PreToolUse",
              permissionDecision: "deny",
              permissionDecisionReason: reason,
            },
          },
    );
  };
  options.hooks = {
    ...options.hooks,
    PreToolUse: [...(options.hooks?.PreToolUse ?? []), { hooks: [ask] }],
  };
};

/** The plugin tool revision each live query's tools were loaded at. */
const pluginToolsLoadedAt = new WeakMap<object, number>();

export { pluginToolsRevision };

/** A query just opened lists fwai's tools as they were at `revision`, read before the open. */
export const notePluginToolsLoaded = (query: object, revision: number) => {
  pluginToolsLoadedAt.set(query, revision);
};

const PLUGIN_TOOLS_RELOAD_TIMEOUT = "10 seconds";

/**
 * Before a normal turn reuses a live query: once plugins' tools changed since its tools were
 * loaded, reconnects fwai's server so Claude lists them again, as an MCP sign-in does. Never while
 * the query runs background work or holds a wake, which then waits for a later turn. Claude adds
 * new tools this way but keeps the text of one it had. A failure is logged and tried next turn.
 */
export const reloadPluginTools = Effect.fn("FwaiClaudeAdapter.reloadPluginTools")(function* <
  M,
  E1,
  E2,
  E3,
>(
  query: {
    readonly reconnectMcpServer: (server: string) => Effect.Effect<void, E1>;
  },
  mcpSession: unknown,
  live: {
    readonly work: Effect.Effect<boolean, E2>;
    readonly wakeup: boolean;
    readonly buffers: Effect.Effect<ReadonlyMap<string, { readonly messages: ReadonlyArray<M> }>>;
    readonly holds: (messages: ReadonlyArray<M>) => Effect.Effect<boolean, E3>;
    readonly nativeThreadId: string;
  },
) {
  if (mcpSession === undefined) return;
  const revision = pluginToolsRevision();
  if ((pluginToolsLoadedAt.get(query) ?? 0) === revision) return;
  if (live.wakeup) return;
  const buffered = (yield* live.buffers).get(live.nativeThreadId)?.messages ?? [];
  const busy = yield* Effect.all([live.work, live.holds(buffered)]).pipe(
    Effect.map(([work, wake]) => work || wake),
    Effect.orElseSucceed(() => true),
  );
  if (busy) return;
  yield* query.reconnectMcpServer(MCP_SERVER_NAME).pipe(
    Effect.timeout(PLUGIN_TOOLS_RELOAD_TIMEOUT),
    Effect.tap(() => Effect.sync(() => pluginToolsLoadedAt.set(query, revision))),
    Effect.catchCause((cause) =>
      Effect.logWarning("Claude could not reload fwai's tools for plugins' tools", { cause }),
    ),
  );
});

/** Which skill an approval is for, which Claude Code leaves out of what it asks with. */
export const withSkill = <Presentation extends { readonly reason?: string }>(
  toolName: string,
  input: { readonly value: unknown },
  presentation: Presentation,
): Presentation => {
  const { skill } = (input.value ?? {}) as { readonly skill?: unknown };
  return toolName === "Skill" &&
    typeof skill === "string" &&
    askedSkill(skillReason(skill)) !== null
    ? { ...presentation, reason: skillReason(skill) }
    : presentation;
};
