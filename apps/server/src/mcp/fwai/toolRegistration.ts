// fwai: the wrappers fwai adds to upstream's MCP tool registration chain (McpHttpServer.ts),
// and the toolkits fwai registers next to upstream's.
import {
  FWAI_MCP_TOOLS,
  FWAI_RUN_ON_LOCAL_TOOL,
  agentFacingMcpText,
  agentMcpToolName,
} from "@t3tools/shared/fwaiMcpNames";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { McpSchema, McpServer } from "effect/ai";

import * as NpmRelease from "../../cloud/npmRelease.ts";
import * as DelegatedWorktreeReclaim from "../../fwai/delegatedWorktreeReclaim.ts";
import * as LocalExecService from "../../fwai/localExec/LocalExecService.ts";
import * as FwaiPeerLinksOff from "../../fwai/peerLinksOff.ts";
import * as FwaiPrivacyConsent from "../../fwai/privacyConsent/FwaiPrivacyConsent.ts";
import * as ThreadCommandExecutor from "../../orchestration-v2/ThreadCommandExecutor.ts";
import * as JobService from "../../personalAgent/jobs/JobService.ts";
import * as PersonalAgentService from "../../personalAgent/PersonalAgentService.ts";
import type * as McpHttpServer from "../McpHttpServer.ts";
import * as ChatAccountHandlers from "./chatAccount/handlers.ts";
import { FwaiChatAccountToolkit } from "./chatAccount/tools.ts";
import * as AccountEnvironmentsHandlers from "./accountEnvironments/handlers.ts";
import { FwaiAccountEnvironmentsToolkit } from "./accountEnvironments/tools.ts";
import * as CloudEnvironmentHandlers from "./cloudEnvironment/handlers.ts";
import { FwaiCloudEnvironmentToolkit } from "./cloudEnvironment/tools.ts";
import * as ConnectHandlers from "./connect/handlers.ts";
import { FwaiConnectToolkit } from "./connect/tools.ts";
import * as CurrentClientHandlers from "./currentClient/handlers.ts";
import { FwaiCurrentClientToolkit } from "./currentClient/tools.ts";
import * as FwaiDesktopHandlers from "./desktop/handlers.ts";
import { FwaiDesktopToolkit } from "./desktop/tools.ts";
import * as DesktopAppHandlers from "./desktopApp/handlers.ts";
import { FwaiDesktopAppToolkit } from "./desktopApp/tools.ts";
import * as McpInvocationContext from "../McpInvocationContext.ts";
import * as OrchestratorMcpService from "../OrchestratorMcpService.ts";
import * as ChatBotHandlers from "../toolkits/chatBot/handlers.ts";
import { ChatBotToolkit } from "../toolkits/chatBot/tools.ts";
import * as LinkHandlers from "../toolkits/link/handlers.ts";
import * as OpsHandlers from "./ops/handlers.ts";
import { OpsToolkit } from "./ops/tools.ts";
import * as LocalExecHandlers from "../toolkits/localExec/handlers.ts";
import { LocalExecToolkit } from "../toolkits/localExec/tools.ts";
import { LinkToolkit } from "../toolkits/link/tools.ts";
import * as PersonalAgentHandlers from "../toolkits/personalAgent/handlers.ts";
import * as FwaiPersonalAgentHandlers from "./personalAgent/handlers.ts";
import { FwaiPersonalAgentToolkit } from "./personalAgent/tools.ts";
import * as JobHandlers from "./jobs/handlers.ts";
import * as LookupGate from "./jobs/lookupGate.ts";
import { closedJobTools, jobToolSchema, windowLinkCall } from "./jobs/registration.ts";
import { checkUserWords, passChecked } from "./jobs/userWords.ts";
import { JobToolkit } from "./jobs/tools.ts";
import * as ProviderHandlers from "./provider/handlers.ts";
import { FwaiProviderToolkit } from "./provider/tools.ts";
import {
  PERSONAL_AGENT_THREAD_TOOLS,
  PersonalAgentToolkit,
} from "../toolkits/personalAgent/tools.ts";

import * as ClientPreferencesHandlers from "./clientPreferences/handlers.ts";
import { ClientPreferencesToolkit } from "./clientPreferences/tools.ts";
import * as CredentialsHandlers from "./credentials/handlers.ts";
import { CredentialsToolkit } from "./credentials/tools.ts";
import * as GatewayHandlers from "./gateway/handlers.ts";
import { GatewayToolkit } from "./gateway/tools.ts";
import * as GroupAiHandlers from "./groupAi/handlers.ts";
import { GroupAiToolkit } from "./groupAi/tools.ts";
import * as GroupChatListing from "./groupChatListing.ts";
import * as GroupChatGate from "./groupChatGate.ts";
import * as ThreadRollback from "./threadRollback.ts";
import * as IssueUpdate from "./issueUpdate.ts";
import * as KeybindingsHandlers from "./keybindings/handlers.ts";
import { FwaiKeybindingsToolkit } from "./keybindings/tools.ts";
import * as PluginCatalogLive from "./pluginCatalogLive.ts";
import { PLUGIN_TOOLS } from "./plugins/pluginCatalog.ts";
import * as PluginsHandlers from "./plugins/handlers.ts";
import * as PluginSessionToolsHandlers from "./plugins/sessionToolsHandlers.ts";
import { FwaiPluginSessionToolkit } from "./plugins/sessionTools.ts";
import { FwaiPluginsToolkit } from "./plugins/tools.ts";
import * as PrivacyConsentHandlers from "./privacyConsent/handlers.ts";
import { PrivacyConsentToolkit } from "./privacyConsent/tools.ts";
import * as ReclaimedSendGate from "./reclaimedSendGate.ts";
import * as SettingsHandlers from "./settings/handlers.ts";
import { FwaiSettingsToolkit } from "./settings/tools.ts";
import * as UsageHandlers from "./usage/handlers.ts";
import { UsageToolkit } from "./usage/tools.ts";
import * as FwaiSyncHandlers from "./sync/handlers.ts";
import { FwaiSyncToolkit } from "./sync/tools.ts";
import * as VaultHandlers from "./vault/handlers.ts";
import { VaultToolkit } from "./vault/tools.ts";
import * as AgentSessionsTools from "./threadProjectTools/agentSessions.ts";
import * as LinkGroupTools from "./threadProjectTools/linkGroup.ts";
import * as ProjectTools from "./threadProjectTools/projects.ts";
import * as ThreadCopyTools from "./threadProjectTools/threadCopy.ts";
import * as WorkflowDefinitionsTools from "./threadProjectTools/workflowDefinitions.ts";
import { agentRequestThreadCall } from "./agentRequestThreadGate.ts";
import { agentWorkCall } from "./agentWorkGate.ts";
import { withFwaiToolDescription } from "./toolDescriptions.ts";
import * as ToolPermissionsHandlers from "./toolPermissions/handlers.ts";
import { ToolPermissionsToolkit } from "./toolPermissions/tools.ts";

export { invocationFields, invocationLookup } from "./invocationFields.ts";
export { GROUP_CHAT_TOOLS } from "./groupChatGate.ts";
export { withFwaiToolDescription } from "./toolDescriptions.ts";

const isCallToolResult = Schema.is(McpSchema.CallToolResult);

const PERSONAL_AGENT_REFUSAL =
  "While handling a colleague's request you may only call fwai_agent_propose, fwai_agent_thread_list, fwai_agent_thread_read and fwai_agent_prior_request_read. Ask for more with grant_access; your user's grants decide.";

/**
 * A colleague request's thread calls only the agent tools, whatever the provider allowed, and the
 * agent's window never reaches one; approved work for a colleague has `agentWorkGate.ts`. The group
 * chat allowlist hangs here too. Inside upstream's spans and analytics: a refusal is recorded.
 */
export const withPersonalAgentGate =
  /* Request instrumentation already owns the span; keep this helper in that context. */
  Effect.fnUntraced(function* <A, E, R>(registration: Effect.Effect<A, E, R>) {
    const server = yield* McpServer.McpServer;
    const agents = yield* Effect.serviceOption(PersonalAgentService.PersonalAgentService);
    const jobs = Option.getOrUndefined(yield* Effect.serviceOption(JobService.JobService));
    const chatServices = yield* GroupChatGate.groupChatGateServices;
    const chatGate = (options: Parameters<ReturnType<typeof GroupChatGate.groupChatTool>>[0]) =>
      GroupChatListing.markingSearch(chatServices)(
        GroupChatGate.groupChatTool(chatServices)(options),
      );
    const sendGate = ReclaimedSendGate.reclaimedSendGate(
      yield* Effect.serviceOption(DelegatedWorktreeReclaim.DelegatedWorktreeReclaim),
    );
    const groupChatTool = (options: Parameters<typeof chatGate>[0]) => sendGate(chatGate(options));
    if (Option.isNone(agents)) {
      const groupGated = McpServer.McpServer.of({
        ...server,
        addTool: Effect.fn("McpServer.addTool")(function (options) {
          return server.addTool(groupChatTool(options));
        }),
      });
      return yield* registration.pipe(Effect.provideService(McpServer.McpServer, groupGated));
    }
    const gated = McpServer.McpServer.of({
      ...server,
      addTool: Effect.fn("McpServer.addTool")(function (unguarded) {
        const options = groupChatTool(unguarded);
        if (PERSONAL_AGENT_THREAD_TOOLS.has(options.tool.name)) return server.addTool(options);
        return server.addTool({
          ...options,
          handle: Effect.fnUntraced(function* (payload) {
            const scope = Option.getOrUndefined(
              yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext),
            );
            const thread = scope?.thread;
            if (thread !== undefined && agents.value.isRequestThread(thread.threadId)) {
              return new McpSchema.CallToolResult({
                isError: true,
                content: [{ type: "text", text: PERSONAL_AGENT_REFUSAL }],
              });
            }
            const { name } = options.tool;
            const linkRefusal = windowLinkCall(name, payload, thread?.threadId);
            if (linkRefusal !== null) return linkRefusal;
            const checked = yield* checkUserWords(name, payload, scope, {
              jobs,
              currentWindow: agents.value.currentWindow,
            });
            return yield* passChecked(checked, (passed) =>
              agentWorkCall(name, passed, scope, chatServices, agents.value, (allowed) =>
                agentRequestThreadCall(
                  name,
                  allowed,
                  thread?.threadId,
                  chatServices.projections,
                  options.handle,
                ),
              ),
            );
          }),
        });
      }),
    });
    return yield* registration.pipe(Effect.provideService(McpServer.McpServer, gated));
  });

const agentFacingDescriptions = (schema: unknown): unknown => {
  if (Array.isArray(schema)) return schema.map(agentFacingDescriptions);
  if (typeof schema !== "object" || schema === null) return schema;
  return Object.fromEntries(
    Object.entries(schema).map(([key, value]) => [
      key,
      key === "description" && typeof value === "string"
        ? agentFacingMcpText(value)
        : agentFacingDescriptions(value),
    ]),
  );
};

const agentFacingStrings = (value: unknown): unknown => {
  if (typeof value === "string") return agentFacingMcpText(value);
  if (Array.isArray(value)) return value.map(agentFacingStrings);
  if (typeof value !== "object" || value === null || value instanceof Uint8Array) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [key, agentFacingStrings(entry)]),
  );
};

/** Whether `tools`, by source name, holds the tool agents call `agentName`. */
export const hasAgentToolName = (tools: ReadonlySet<string>, agentName: string) => {
  for (const tool of tools) if (agentMcpToolName(tool) === agentName) return true;
  return false;
};

const PLUGIN_AGENT_TOOLS: ReadonlySet<string> = new Set(
  [...PLUGIN_TOOLS].map((tool) => agentMcpToolName(tool)),
);

/** `fwai_plugin_query` or `fwai_plugin_call` by the name agents see: always a direct tool. */
export const isPluginTool = (agentName: string) => PLUGIN_AGENT_TOOLS.has(agentName);

/** A tool Codex lists only on its direct server: upstream's set, and the plugin tools. */
export const isCodexDirectTool = (tools: ReadonlySet<string>, agentName: string) =>
  hasAgentToolName(tools, agentName) || isPluginTool(agentName);

/** Each MCP server's tools by the name agents see, to the name they were registered under. */
const sourceNamesByServer = new WeakMap<object, Map<string, string>>();

/**
 * Why `tool` cannot be registered: `t3_x` and `fwai_x` would both reach agents as `fwai_code_x`,
 * and agent text names an `fwai_*` tool only when FWAI_MCP_TOOLS lists it.
 */
const agentNameClash = (server: object, tool: string): string | undefined => {
  if (tool.startsWith("fwai_") && !FWAI_MCP_TOOLS.has(tool)) {
    return `MCP tool ${tool} is missing from FWAI_MCP_TOOLS (@t3tools/shared/fwaiMcpNames).`;
  }
  const names = sourceNamesByServer.get(server) ?? new Map<string, string>();
  sourceNamesByServer.set(server, names);
  const agentName = agentMcpToolName(tool);
  const taken = names.get(agentName);
  if (taken !== undefined && taken !== tool) {
    return `MCP tools ${taken} and ${tool} would both reach agents as ${agentName}; rename one.`;
  }
  names.set(agentName, tool);
  return undefined;
};

/**
 * Agents see `t3_*` and `fwai_*` tools as `fwai_code_*` in names, descriptions and errors; the gate
 * and analytics inside keep internal names. Peer link tools are skipped while links are off; two
 * tools sharing an agent name stop the server. Keeps the plugin tools for pluginCatalogLive.ts.
 */
const withAgentFacingNames =
  /* Request instrumentation already owns the span; keep this helper in that context. */
  Effect.fnUntraced(function* <A, E, R>(registration: Effect.Effect<A, E, R>) {
    const server = yield* McpServer.McpServer;
    const disabled = yield* FwaiPeerLinksOff.DisabledMcpTools;
    const withJobSchema = yield* jobToolSchema;
    const kept = PluginCatalogLive.makeKept();
    const renamed = McpServer.McpServer.of({
      ...server,
      addTool: Effect.fn("McpServer.addTool")(function (registered) {
        const options = withJobSchema(registered);
        const { tool } = options;
        const clash = agentNameClash(server, tool.name);
        if (clash !== undefined) return Effect.die(new Error(clash));
        if (disabled.has(tool.name)) return Effect.void;
        const final: typeof options = {
          ...options,
          tool: new McpSchema.Tool({
            ...tool,
            name: agentMcpToolName(tool.name),
            ...(tool.description === undefined
              ? {}
              : { description: agentFacingMcpText(withFwaiToolDescription(tool)) }),
            inputSchema: agentFacingDescriptions(tool.inputSchema) as typeof tool.inputSchema,
            ...(tool.outputSchema === undefined
              ? {}
              : {
                  outputSchema: agentFacingDescriptions(
                    tool.outputSchema,
                  ) as typeof tool.outputSchema,
                }),
          }),
          handle: (payload) =>
            options.handle(payload).pipe(
              Effect.map((result) =>
                isCallToolResult(result) && result.isError === true
                  ? new McpSchema.CallToolResult({
                      ...result,
                      content: agentFacingStrings(result.content) as typeof result.content,
                      ...(result.structuredContent === undefined
                        ? {}
                        : {
                            structuredContent: agentFacingStrings(
                              result.structuredContent,
                            ) as typeof result.structuredContent,
                          }),
                    })
                  : result,
              ),
            ),
        };
        PluginCatalogLive.keep(kept, server, tool.name, final);
        return server.addTool(final);
      }),
    });
    const registered = yield* registration.pipe(
      Effect.provideService(McpServer.McpServer, renamed),
    );
    yield* PluginCatalogLive.follow(kept);
    return registered;
  });

/** Upstream's `Layer.effectDiscard` for a tool registration, with agent-facing names outermost. */
export const layer = <A, E, R>(registration: Effect.Effect<A, E, R>) =>
  Layer.effectDiscard(withAgentFacingNames(registration));

/** `fwai_privacy_consent`, with the service it calls. */
export const privacyConsentLayer = (register: typeof McpHttpServer.toolkitRegistration) =>
  register(PrivacyConsentToolkit, PrivacyConsentHandlers.layer).pipe(
    Layer.provide(Layer.merge(FwaiPrivacyConsent.layer, ThreadCommandExecutor.layer)),
  );

/**
 * fwai's toolkits (links, personal agent, group chat, local execution, vault, credentials, rewind,
 * issue edits, client preferences and switches, desktop, settings, shortcuts, providers, usage,
 * Gateway, Connect, sync, link groups, projects, other CLIs' sessions, workflows, thread copies,
 * ops tools, plugins and their tools), registered like upstream's.
 */
export const toolkitLayers = (register: typeof McpHttpServer.toolkitRegistration) =>
  [
    register(LinkToolkit, LinkHandlers.layer),
    register(PersonalAgentToolkit, PersonalAgentHandlers.layer),
    register(ChatBotToolkit, ChatBotHandlers.layer),
    register(ToolPermissionsToolkit, ToolPermissionsHandlers.layer),
    // A group run lists only the tools its bot holds; search marks the rest (§7a.2).
    GroupChatListing.layerGroupChatListing,
    register(LocalExecToolkit, LocalExecHandlers.layer),
    register(FwaiSyncToolkit, FwaiSyncHandlers.layer),
    privacyConsentLayer(register),
    register(VaultToolkit, VaultHandlers.layer),
    register(CredentialsToolkit, CredentialsHandlers.layer),
    register(ThreadRollback.ThreadRollbackToolkit, ThreadRollback.layer),
    register(IssueUpdate.IssueUpdateToolkit, IssueUpdate.layer),
    register(FwaiDesktopToolkit, FwaiDesktopHandlers.layer),
    register(FwaiDesktopAppToolkit, DesktopAppHandlers.layer),
    register(FwaiCurrentClientToolkit, CurrentClientHandlers.layer),
    register(FwaiCloudEnvironmentToolkit, CloudEnvironmentHandlers.layer),
    register(FwaiAccountEnvironmentsToolkit, AccountEnvironmentsHandlers.layer),
    register(FwaiConnectToolkit, ConnectHandlers.layer),
    register(FwaiPersonalAgentToolkit, FwaiPersonalAgentHandlers.layer),
    register(JobToolkit, JobHandlers.layer),
    register(LookupGate.LookupGateToolkit, LookupGate.layer),
    register(ClientPreferencesToolkit, ClientPreferencesHandlers.layer).pipe(
      Layer.provide(ThreadCommandExecutor.layer),
    ),
    register(FwaiSettingsToolkit, SettingsHandlers.layer).pipe(
      Layer.provide(ThreadCommandExecutor.layer),
    ),
    register(FwaiKeybindingsToolkit, KeybindingsHandlers.layer).pipe(
      Layer.provide(ThreadCommandExecutor.layer),
    ),
    register(FwaiProviderToolkit, ProviderHandlers.layer),
    register(UsageToolkit, UsageHandlers.layer),
    register(GatewayToolkit, GatewayHandlers.layer),
    register(FwaiChatAccountToolkit, ChatAccountHandlers.layer),
    // `edit` changes a group task as `schedule_task` does, through the same service.
    register(GroupAiToolkit, GroupAiHandlers.layer).pipe(
      Layer.provide(OrchestratorMcpService.layer),
    ),
    register(LinkGroupTools.LinkGroupToolkit, LinkGroupTools.layer),
    register(ProjectTools.ProjectToolkit, ProjectTools.layer),
    register(AgentSessionsTools.AgentSessionsToolkit, AgentSessionsTools.layer),
    register(WorkflowDefinitionsTools.WorkflowDefinitionsToolkit, WorkflowDefinitionsTools.layer),
    register(ThreadCopyTools.ThreadCopyToolkit, ThreadCopyTools.layer),
    // The WebSocket handlers get their own release lookup; the update tool gets one here.
    register(OpsToolkit, OpsHandlers.layer).pipe(Layer.provide(NpmRelease.layer)),
    register(FwaiPluginsToolkit, PluginsHandlers.layer),
    register(FwaiPluginSessionToolkit, PluginSessionToolsHandlers.layer),
  ] as const;

/**
 * Peer link tools while peer links are off, `run_on_local` outside a cloud environment, and the
 * tools of fwai Bot's jobs while those are closed here.
 */
export const layerDisabledMcpTools = Layer.effect(
  FwaiPeerLinksOff.DisabledMcpTools,
  Effect.gen(function* () {
    const disabled = yield* FwaiPeerLinksOff.DisabledMcpTools;
    const cloud = yield* LocalExecService.isCloudEnvironment.pipe(Effect.orDie);
    return new Set([
      ...disabled,
      ...(cloud ? [] : [FWAI_RUN_ON_LOCAL_TOOL]),
      ...(yield* closedJobTools),
    ]);
  }),
).pipe(Layer.provide(FwaiPeerLinksOff.layerDisabledMcpTools));
