import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as LinkService from "../../link/LinkService.ts";
import * as PersonalAgentService from "../../personalAgent/PersonalAgentService.ts";
import * as ChatBotService from "../../chatBot/ChatBotService.ts"; // fwai:
import * as LocalExecService from "../../fwai/localExec/LocalExecService.ts";
import * as ThreadShareService from "../../threadShare/ThreadShareService.ts";
import * as VaultService from "../../vault/VaultService.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { McpProviderSessions } from "@t3tools/provider-core/server/McpProviderSessions";
import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  type RuntimeMode,
  ThreadId,
} from "@t3tools/contracts";
import * as ThreadViewers from "../../orchestration-v2/ThreadViewers.ts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HandoffTestkit from "../../../testkit/fwai/FwaiMcpToolkitSupport.ts";
import { McpSchema, McpServer } from "effect/ai";
import * as FwaiToolRegistration from "./toolRegistration.ts";
import * as GroupChatGate from "./groupChatGate.ts";
import type { FwaiCallerRun } from "./chatBotCaller.ts";

import { AssetSigner } from "../../assets/AssetSigner.ts";
import { ServerSecretStore } from "../../auth/ServerSecretStore.ts";
import { ServerConfig } from "../../config.ts";
import { DeviceService } from "../../device/DeviceService.ts";
import { ServerEnvironment } from "../../environment/ServerEnvironment.ts";
import { GitManager } from "../../git/GitManager.ts";
import { GitWorkflowService } from "../../git/GitWorkflowService.ts";
import { HostResources } from "../../resourceTelemetry/HostResources.ts";
import { TaskFolders } from "../../workspace/TaskFolders.ts";
import { WorkspaceFolders } from "../../workspace/WorkspaceFolders.ts";
import { McpSignIn } from "../../mcpApps/McpSignIn.ts";
import * as McpHttpServer from "../../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import { PreviewAutomationBroker } from "../../mcp/PreviewAutomationBroker.ts";
import { OrchestratorV2 } from "../../orchestration-v2/Orchestrator.ts";
import { ProviderAdapterRegistryV2 } from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import { ThreadIssueService } from "../../orchestration-v2/ThreadIssueService.ts";
import { ThreadLaunchService } from "../../orchestration-v2/ThreadLaunchService.ts";
import { ThreadImportService } from "../../orchestration-v2/ThreadImportService.ts";
import { ThreadManagementService } from "../../orchestration-v2/ThreadManagementService.ts";
import { ThreadSearch } from "../../orchestration-v2/ThreadSearch.ts";
import { PeerForwarding } from "../../peer/PeerForwarding.ts";
import { PeerLinkRequests } from "../../peer/PeerLinkRequests.ts";
import { PeerLinks } from "../../peer/PeerLinks.ts";
import { RemoteDelegation } from "../../peer/RemoteDelegation.ts";
import { PreviewManager } from "../../preview/Manager.ts";
import { Workflows } from "../../workflows/Workflows.ts";
import { PreviewBrowser } from "../../preview/PreviewBrowser.ts";
import { ManagedProjectFolders } from "../../project/ManagedProjectFolders.ts";
import { ProjectCloneTracker } from "../../project/ProjectCloneTracker.ts";
import { ProjectService } from "../../project/ProjectService.ts";
import { ProjectSetupScriptRunner } from "../../project/ProjectSetupScriptRunner.ts";
import { IssueService } from "../../issue/IssueService.ts";
import { PullRequestReviewGuideService } from "../../pullRequest/PullRequestReviewGuideService.ts";
import { PullRequestService } from "../../pullRequest/PullRequestService.ts";
import { ScheduledTaskService } from "../../scheduledTasks/ScheduledTaskService.ts";
import { SecretRequests } from "../../secrets/SecretRequests.ts";
import { FeedbackStore } from "../../feedback/FeedbackStore.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { SourceControlRepositoryService } from "../../sourceControl/SourceControlRepositoryService.ts";
import { GitVcsDriver } from "../../vcs/GitVcsDriver.ts";
import { VcsStatusBroadcaster } from "../../vcs/VcsStatusBroadcaster.ts";
import { DocumentText } from "../../provider/DocumentText.ts";
import { EnvironmentThemeService } from "../../environmentTheme.ts";
import { ProviderRegistry } from "../../provider/ProviderRegistry.ts";

// What a run a group chat started may see and call, measured on every real tool.
// Registration only stores tool definitions, so the handlers' services are never called.
const toolHandlerServices = Layer.mergeAll(
  Layer.mock(AssetSigner)({}),
  Layer.mock(DeviceService)({}),
  Layer.mock(DocumentText)({}),
  Layer.mock(EnvironmentThemeService)({}),
  Layer.mock(GitVcsDriver)({}),
  Layer.mock(GitWorkflowService)({}),
  Layer.mock(HostResources)({}),
  Layer.mock(TaskFolders)({}),
  Layer.mock(WorkspaceFolders)({}),
  Layer.mock(McpSignIn)({}),
  Layer.mock(IssueService)({}),
  Layer.mock(ManagedProjectFolders)({ namedProjectsRoot: "" }),
  Layer.mock(McpProviderSessions)({
    toolResultEpoch: () => Effect.succeed(0),
    areToolResultImagesRecovered: () => Effect.succeed(false),
    recordToolResult: () => Effect.void,
  }),
  ThreadViewers.layer,
  Layer.mock(OrchestratorV2)({}),
  Layer.mock(PeerForwarding)({}),
  Layer.mock(PeerLinkRequests)({}),
  Layer.mock(PeerLinks)({}),
  Layer.mock(PreviewAutomationBroker)({}),
  Layer.mock(PreviewBrowser)({}),
  Layer.mock(PreviewManager)({}),
  Layer.mock(Workflows)({}),
  Layer.mock(ProjectCloneTracker)({}),
  Layer.mock(ProjectService)({}),
  Layer.mock(ProjectSetupScriptRunner)({}),
  Layer.mock(ProviderAdapterRegistryV2)({}),
  Layer.mock(ProviderRegistry)({}),
  Layer.mock(PullRequestReviewGuideService)({}),
  Layer.mock(PullRequestService)({}),
  Layer.mock(GitManager)({}),
  Layer.mock(RemoteDelegation)({}),
  Layer.mock(ScheduledTaskService)({}),
  Layer.mock(SecretRequests)({}),
  // fwai: services the fwai tools declare.
  Layer.mock(VaultService.VaultService)({}),
  Layer.mock(ThreadShareService.ThreadShareService)({}),
  Layer.mock(LinkService.LinkService)({}),
  Layer.mock(PersonalAgentService.PersonalAgentService)({ isRequestThread: () => false }),
  Layer.mock(ChatBotService.ChatBotService)({}), // fwai:
  Layer.mock(LocalExecService.LocalExecService)({}),
  Layer.mock(FeedbackStore)({}),
  NodeSqliteClient.layer({ filename: ":memory:" }),
  ServerConfig.layerTest(process.cwd(), { prefix: "t3-agent-context-budget-" }),
  Layer.mock(ServerEnvironment)({}),
  Layer.mock(ServerSecretStore)({}),
  Layer.mock(ServerSettingsService)({}),
  Layer.mock(SourceControlRepositoryService)({}),
  Layer.mock(ThreadIssueService)({}),
  Layer.mock(ThreadLaunchService)({}),
  Layer.mock(ThreadImportService)({}),
  HandoffTestkit.layerUnused,
  Layer.mock(ThreadManagementService)({}),
  Layer.mock(ThreadSearch)({}),
  Layer.mock(VcsStatusBroadcaster)({}),
).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

const layerTools = McpHttpServer.layerTools.pipe(
  Layer.merge(McpHttpServer.layerToolSearch),
  Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
  Layer.provide(toolHandlerServices),
);

const client = McpSchema.McpServerClient.of({
  clientId: 1,
  clientCapabilities: {},
  clientInfo: { name: "group-chat-test", version: "1.0.0" },
  protocolVersion: "2025-06-18",
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "group-chat-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

const scopeOf = (input: { readonly subagent?: boolean; readonly fwaiRun?: FwaiCallerRun }) => ({
  environmentId: EnvironmentId.make("environment-group-chat"),
  requestNamespace: "session-group-chat",
  thread: {
    threadId: ThreadId.make("thread-bot"),
    providerSessionId: "session-group-chat",
    providerInstanceId: ProviderInstanceId.make("codex"),
    ...(input.subagent === true ? { subagent: true } : {}),
  },
  client: undefined,
  capabilities: new Set<McpInvocationContext.McpCapability>([
    "preview",
    "orchestration",
    "worktree",
    "device",
    "pull-requests",
    "issues",
    "background-wait",
  ]),
  issuedAt: 1,
  ...(input.fwaiRun === undefined ? {} : { fwaiRun: input.fwaiRun }),
});

const groupChat = (runtimeMode: RuntimeMode) => ({
  threadId: ThreadId.make("thread-bot"),
  projectId: ProjectId.make("project-bot"),
  worktreePath: null,
  runtimeMode,
});
const delivery: FwaiCallerRun = {
  originBotDeliveryId: "delivery-1",
  botDeliveryId: "delivery-1",
  groupChat: groupChat("full-access"),
};
const groupRun = scopeOf({ fwaiRun: delivery });
/** The same run when its bot's ceiling (or its thread) is below full access. */
const supervisedGroupRun = scopeOf({
  fwaiRun: { ...delivery, groupChat: groupChat("approval-required") },
});
/** A delegated child, or its child: the delivery's origin only, never its own reply. */
const groupChild = scopeOf({
  subagent: true,
  fwaiRun: { originBotDeliveryId: "delivery-1", groupChat: groupChat("full-access") },
});
/** A continuation of the owner's own run: whoever's message, the owner's account included. */
const ownerRun = scopeOf({});

const listed = (scope: McpInvocationContext.McpInvocationScope) =>
  Effect.gen(function* () {
    const mcp = yield* McpServer.McpServer;
    return yield* Effect.sync(() =>
      mcp.tools
        .filter(({ annotations }) => {
          const enabledWhen = Context.getOrUndefined(annotations, McpSchema.EnabledWhen);
          return enabledWhen === undefined || enabledWhen(client.initializePayload);
        })
        .map(({ tool }) => tool.name),
    ).pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, scope));
  });

const call = (
  scope: McpInvocationContext.McpInvocationScope,
  name: string,
  args: Record<string, unknown>,
) =>
  Effect.gen(function* () {
    const mcp = yield* McpServer.McpServer;
    return JSON.stringify(
      yield* mcp
        .callTool({ name, arguments: args })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
          Effect.provideService(McpSchema.McpServerClient, client),
          Effect.result,
        ),
    );
  });

const FORBIDDEN = [
  "secret_list",
  "request_secret",
  "fwai_code_thread_launch",
  "fwai_code_thread_send",
  "fwai_code_thread_read",
  "fwai_code_thread_list",
  "fwai_code_mcp_server_update",
  "fwai_code_project_update",
  "fwai_code_environment_preferences_update",
  "fwai_code_workflow",
  "fwai_code_agent_request",
  "fwai_code_thread_shares",
  "run_scheduled_task_now",
  "pull_request_merge",
  "watch_pull_request",
  "unwatch_pull_request",
  "link_pull_request",
  "write_pull_request_guides",
  "html_preview",
  "html_render",
];

/** The group's own scheduled tasks: the group run's, never a delegated child's. */
const SCHEDULE_TOOLS = ["schedule_task", "list_scheduled_tasks", "delete_scheduled_task"];

const agentName = (name: string) => name.replace(/^t3_/u, "fwai_code_");

it.layer(layerTools)("group chat tool allowlist", (it) => {
  it.effect("a group chat run lists only allowlisted tools, never the vault or other threads", () =>
    Effect.gen(function* () {
      const names = yield* listed(groupRun);
      const allowed = new Set([...FwaiToolRegistration.GROUP_CHAT_TOOLS].map(agentName));
      expect(names.filter((name) => !allowed.has(name))).toEqual([]);
      for (const name of FORBIDDEN) expect(names).not.toContain(name);
      expect(names).toEqual(
        expect.arrayContaining([
          "delegate_task",
          "fwai_code_chat_mention",
          "fwai_code_chat_history",
          "fwai_code_chat_attachment",
          "fwai_code_chat_attach",
          ...SCHEDULE_TOOLS,
        ]),
      );
    }),
  );

  it.effect(
    "delegated children and grandchildren get the same allowlist, without chat_mention",
    () =>
      Effect.gen(function* () {
        const names = yield* listed(groupChild);
        for (const name of [...FORBIDDEN, ...SCHEDULE_TOOLS]) expect(names).not.toContain(name);
        expect(names).toContain("fwai_code_chat_history");
        expect(names).toContain("fwai_code_chat_attachment");
        expect(names).not.toContain("fwai_code_chat_mention");
        expect(names).not.toContain("fwai_code_chat_attach");
      }),
  );

  it.effect("the owner's own runs keep every tool and never see the group chat tools", () =>
    Effect.gen(function* () {
      const names = yield* listed(ownerRun);
      expect(names).toEqual(expect.arrayContaining(["secret_list", "fwai_code_thread_launch"]));
      expect(names).not.toContain("fwai_code_chat_mention");
      expect(names).not.toContain("fwai_code_chat_history");
      expect(names).not.toContain("fwai_code_chat_attachment");
      expect(names).not.toContain("fwai_code_chat_attach");
    }),
  );

  it.effect(
    "calls outside the allowlist are refused before any handler, also through tool_call",
    () =>
      Effect.gen(function* () {
        for (const scope of [groupRun, groupChild]) {
          for (const name of ["secret_list", "request_secret", "fwai_code_thread_launch"]) {
            // Hidden tools are not found at all; nothing reaches their handlers.
            expect(yield* call(scope, name, {})).toContain(`Tool '${name}' not found`);
            const proxied = yield* call(scope, "tool_call", { name, arguments: {} });
            expect(proxied).toMatch(/not found|"isError":true/u);
            expect(proxied).not.toContain('"isError":false');
          }
        }
      }),
  );

  it.effect(
    "a delegated child cannot call the group's schedule tools, also through tool_call",
    () =>
      Effect.gen(function* () {
        for (const name of SCHEDULE_TOOLS) {
          expect(yield* call(groupChild, name, {})).toContain(`Tool '${name}' not found`);
          const proxied = yield* call(groupChild, "tool_call", { name, arguments: {} });
          expect(proxied).toMatch(/not found|"isError":true/u);
          expect(proxied).not.toContain('"isError":false');
        }
      }),
  );

  it.effect("a group chat run's schedule calls never reach upstream's scheduler", () =>
    Effect.gen(function* () {
      // ScheduledTaskService is an empty mock here: reaching it would die, not refuse.
      const result = yield* call(groupRun, "list_scheduled_tasks", {});
      expect(result).toContain('"isError":true');
      expect(result).toContain("may only use tools for work in this thread");
    }),
  );

  it.effect("a group chat run cannot type a vault secret into a page", () =>
    Effect.gen(function* () {
      const result = yield* call(groupRun, "preview_act", {
        action: "type",
        locator: "aria-ref=e1",
        secretRef: "ref-1",
      });
      expect(result).toContain("cannot use the vault");
    }),
  );

  it.effect("tool_search finds nothing outside the allowlist for a group chat run", () =>
    Effect.gen(function* () {
      const found = JSON.parse(
        yield* call(groupRun, "tool_search", { query: "secret vault thread launch" }),
      ) as { success: { structuredContent: { tools: ReadonlyArray<{ name: string }> } } };
      const names = found.success.structuredContent.tools.map((tool) => tool.name);
      expect(names.length).toBeGreaterThan(0);
      for (const name of FORBIDDEN) expect(names).not.toContain(name);
    }),
  );
  it.effect(
    "below full access a group chat run lists no browser, device or outward-writing tool",
    () =>
      Effect.gen(function* () {
        const names = yield* listed(supervisedGroupRun);
        const blocked = names.filter(
          (name) =>
            name.startsWith("preview_") ||
            name.startsWith("fwai_code_preview_") ||
            name.startsWith("device_") ||
            [
              "pull_request_create",
              "pull_request_update",
              "pull_request_review",
              "pull_request_respond",
              "ci_rerun",
              "create_issue",
              "comment_on_issue",
              "set_issue_state",
            ].includes(name),
        );
        expect(blocked).toEqual([]);
        // Its reply's files stay within this request's own folders, so they need no full access.
        expect(names).toContain("fwai_code_chat_attach");
        expect(names).toEqual(expect.arrayContaining(["delegate_task", "read_issue"]));
      }),
  );

  it.effect("the group chat tools cost a bounded context, and only group chat runs", () =>
    Effect.gen(function* () {
      const mcp = yield* McpServer.McpServer;
      const chatTools = mcp.tools.filter(({ annotations }) =>
        GroupChatGate.GROUP_CHAT_ONLY_ENABLED.has(
          Context.getOrUndefined(annotations, McpSchema.EnabledWhen),
        ),
      );
      expect(chatTools.map(({ tool }) => tool.name).toSorted()).toEqual([
        "fwai_code_chat_attach",
        "fwai_code_chat_attachment",
        "fwai_code_chat_history",
        "fwai_code_chat_mention",
      ]);
      const bytes = Buffer.byteLength(
        JSON.stringify(
          chatTools.map(({ tool }) => ({
            name: tool.name,
            description: tool.description,
            inputSchema: tool.inputSchema,
          })),
        ),
        "utf8",
      );
      // Raise only with the eval cases that cover these descriptions (evals/README.md).
      // chat_attachment raised it from 1,100 with fwai-chat-bot-reads-attached-file; chat_attach
      // from 1,500 with fwai-chat-bot-attaches-generated-chart and the secret-request case.
      expect(bytes).toBeLessThanOrEqual(2_200);
    }),
  );
});
