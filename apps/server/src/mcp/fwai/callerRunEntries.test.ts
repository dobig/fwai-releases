import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  ChatImageAttachment,
  EnvironmentId,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2ThreadShell,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import { agentMcpToolName } from "@t3tools/shared/fwaiMcpNames";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { McpSchema, McpServer } from "effect/ai";

import * as AssetSigner from "../../assets/AssetSigner.ts";
import * as PendingUploadOwners from "../../assets/PendingUploadOwners.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../config.ts";
import * as ThreadLaunch from "../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../../peer/PeerForwarding.ts";
import * as ManagedProjectFolders from "../../project/ManagedProjectFolders.ts";
import * as Project from "../../project/ProjectService.ts";
import * as DocumentText from "../../provider/DocumentText.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import * as McpHttpServer from "../McpHttpServer.ts";
import * as FwaiMcpToolkitSupport from "../../../testkit/fwai/FwaiMcpToolkitSupport.ts";
import * as McpInvocationContext from "../McpInvocationContext.ts";
import * as McpToolAccess from "../McpToolAccess.ts";
import { idleThreadProjection, liveThreadShell } from "../McpToolAccess.testkit.ts";
import * as AttachmentHandlers from "../toolkits/attachment/handlers.ts";
import { AttachmentToolkit } from "../toolkits/attachment/tools.ts";
import * as ProjectHandlers from "../toolkits/project/handlers.ts";
import { ProjectToolkit } from "../toolkits/project/tools.ts";

// R123: work t3_thread_launch and t3_thread_send_attachments start acts as the calling run `/mcp`
// auth read, also when the caller is background work or the owner's run on a collaborator's
// credential.
const projectId = ProjectId.make("project:mcp-test");
const callerId = ThreadId.make("thread:shared-full-access");
const agent = ProviderInstanceId.make("codex");
const collaborator = {
  actingAccountId: "account:bob",
  runtimeModeCeiling: "approval-required",
} as const;

const callers = {
  "background work": {
    ...liveThreadShell(callerId, { activeRunId: null }),
    pendingBackgroundTasks: [
      { taskId: "task:background", kind: "subagent" as const, providerInstanceId: agent },
    ],
  },
  "the owner's run on a collaborator's credential": liveThreadShell(callerId),
} satisfies Record<string, OrchestrationV2ThreadShell>;

const scope: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("environment"),
  requestNamespace: "provider-session",
  thread: { threadId: callerId, providerSessionId: "provider-session", providerInstanceId: agent },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
  fwaiRun: collaborator,
};

// A group chat request's work also carries its delivery into the thread it launches.
const launchers = {
  "the collaborator": collaborator,
  "a group chat request": { ...collaborator, originBotDeliveryId: "delivery-d1" },
} as const;

/** `t3_thread_launch` with `notifyOnCompletion` from `caller`: what it launched and the notice. */
const launchUntilNotice = (
  caller: OrchestrationV2ThreadShell,
  fwaiRun: McpInvocationContext.McpInvocationScope["fwaiRun"],
) =>
  Effect.gen(function* () {
    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    // The notice that the launched thread ended wakes the caller as it was at launch (3.5).
    const notice = yield* Deferred.make<OrchestrationV2ServerCommand>();
    const dependencies = Layer.mergeAll(
      Layer.mock(ProviderRegistry.ProviderRegistry)({
        getProviders: Effect.succeed([]),
        refreshWorkspaceSnapshot: () => Effect.succeed([]),
      }),
      ServerSettings.layerTest(),
      Layer.succeed(McpInvocationContext.McpInvocationContext, { ...scope, fwaiRun }),
      Layer.mock(ThreadManagement.ThreadManagementService)({
        getThreadShell: (id) => Effect.succeed(id === callerId ? caller : null),
        waitForThread: () =>
          Effect.succeed({
            timedOut: false,
            run: { status: "completed" },
            resultRun: null,
          } as never),
        dispatch: (command) =>
          Deferred.succeed(notice, command).pipe(Effect.as({ sequence: 1 } as never)),
      }),
      Layer.mock(ThreadLaunch.ThreadLaunchService)({
        checkWorktreeBase: () => Effect.void,
        launch: (launch) => {
          launched.push(launch);
          return Effect.succeed({
            threadId: launch.threadId,
            projection: {
              thread: {
                id: launch.threadId,
                projectId,
                title: launch.title,
                modelSelection: launch.modelSelection,
              },
              runs: [
                {
                  id: "run:launched",
                  userMessageId: launch.initialMessage?.messageId,
                  status: "running",
                },
              ],
            },
            resumed: false,
          } as unknown as ThreadLaunch.ThreadLaunchResult);
        },
      }),
      Layer.mock(Project.ProjectService)({
        getById: (id) =>
          Effect.succeedSome({
            id,
            workspaceRoot: "/projects/client-target",
            defaultModelSelection: null,
          } as never),
        workspaceScanDirectory: Effect.succeed,
      }),
      Layer.mock(PeerForwarding.PeerForwarding)({}),
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
        namedProjectsRoot: "/projects",
        isScratchProject: () => Effect.succeed(false),
      }),
      DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer)),
      FwaiMcpToolkitSupport.layerPullRequestLaunchUnused,
    ).pipe(
      Layer.provideMerge(GitVcsDriver.layer),
      Layer.provideMerge(VcsProcess.layer),
      Layer.provideMerge(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-caller-run-launch-" }).pipe(
          Layer.provide(NodeServices.layer),
        ),
      ),
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    yield* toolkit
      .handle("t3_thread_launch", {
        projectId,
        title: "Worker",
        modelSelection: caller.modelSelection,
        message: "Go.",
        notifyOnCompletion: true,
      })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
    const ended = yield* Deferred.await(notice).pipe(Effect.timeout("5 seconds"));
    return { launched, ended };
  });

it.effect.each(
  Object.entries(callers).flatMap(([name, caller]) =>
    Object.entries(launchers).map(([who, fwaiRun]) => [name, who, caller, fwaiRun] as const),
  ),
)("t3_thread_launch from %s starts its thread as %s", ([, , caller, fwaiRun]) =>
  Effect.gen(function* () {
    const { launched, ended } = yield* launchUntilNotice(caller, fwaiRun);
    expect(launched[0]).toMatchObject({ runtimeMode: "approval-required", ...fwaiRun });
    expect(ended).toMatchObject({ type: "message.dispatch", threadId: callerId, ...fwaiRun });
  }),
);

// The notice wakes the owner's caller with the client its turn came from, still to be confirmed;
// nobody else's turn lends one, and the launched thread borrows none.
it.effect.each([
  ["the owner's turn", {}],
  ["a colleague's turn", collaborator],
  ["a group chat request's turn", { originBotDeliveryId: "delivery-d1" }],
  ["an unattended turn", { unattended: true }],
] as const)(
  "the notice that a thread %s launched ended borrows its client only from the owner",
  ([, who]) =>
    Effect.gen(function* () {
      const { launched, ended } = yield* launchUntilNotice(callers["background work"], {
        ...who,
        originClientSessionId: "session-phone",
      });
      expect(launched[0]).not.toHaveProperty("originClientSessionId");
      if (Object.keys(who).length === 0) {
        expect(ended).toMatchObject({
          originClientSessionId: "session-phone",
          inheritedOriginClient: true,
        });
      } else {
        expect(ended).toMatchObject(who);
        expect(ended).not.toHaveProperty("originClientSessionId");
        expect(ended).not.toHaveProperty("inheritedOriginClient");
      }
    }),
);

const targetId = ThreadId.make("thread:supervised-target");
const stored = ChatImageAttachment.make({
  type: "image",
  id: "owned-image",
  name: "original.png",
  mimeType: "image/png",
  sizeBytes: 12,
});

it.effect.each(Object.entries(callers))(
  "t3_thread_send_attachments from %s sends as the collaborator",
  ([, caller]) => {
    const sent: Array<ThreadManagement.ThreadManagementSendInput> = [];
    const target = liveThreadShell(targetId, { runtimeMode: "approval-required" });
    return Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const result = yield* server
        .callTool({
          name: agentMcpToolName("t3_thread_send_attachments"),
          // fwai: collaboratorGate lets another account's run send only to its own threads.
          arguments: { threadId: callerId, message: "See the file.", attachments: [stored] },
        })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
          Effect.provideService(
            McpSchema.McpServerClient,
            McpSchema.McpServerClient.of({
              clientId: 1,
              protocolVersion: "2025-06-18",
              clientCapabilities: {},
              clientInfo: { name: "mcp-test", version: "1" },
              initializePayload: {
                protocolVersion: "2025-06-18",
                capabilities: {},
                clientInfo: { name: "mcp-test", version: "1" },
              },
              getClient: Effect.die("unused"),
            }),
          ),
        );
      expect(result.isError, JSON.stringify(result)).not.toBe(true);
      expect(sent[0]).toMatchObject(collaborator);
    }).pipe(
      Effect.provide(
        McpHttpServer.layerAttachmentToolkit.pipe(
          Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
          Layer.provide(
            Layer.mock(ThreadManagement.ThreadManagementService)({
              getThreadShell: (id) => Effect.succeed(id === callerId ? caller : target),
              getProjectThreadRecords: () =>
                Effect.succeed({
                  ...idleThreadProjection({ ...target, id: callerId }),
                  messages: [{ attachments: [stored] }],
                } as never),
              sendToThread: (input) =>
                Effect.sync(() => {
                  sent.push(input);
                  return {
                    message: { attachments: [] },
                    run: { id: "run:sent", status: "running" },
                    delivery: "started",
                  } as never;
                }),
            }),
          ),
          Layer.provide(AssetSigner.layer.pipe(Layer.provideMerge(ServerSecretStore.layer))),
          Layer.provide(
            ServerConfig.layerTest(process.cwd(), { prefix: "t3-caller-run-attachment-" }),
          ),
          Layer.provide(
            DocumentText.layer.pipe(
              Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
            ),
          ),
          Layer.provide(NodeCrypto.layer),
        ),
      ),
    );
  },
);

// Past the owner's approval (groupChatGate), a group chat run's send carries its request.
it.effect("t3_thread_send_attachments from a group chat run sends as its request", () => {
  const sent: Array<ThreadManagement.ThreadManagementSendInput> = [];
  const fwaiRun = { ...collaborator, originBotDeliveryId: "delivery-d1" };
  const caller = liveThreadShell(callerId);
  const dependencies = Layer.mergeAll(
    Layer.mock(ThreadManagement.ThreadManagementService)({
      getThreadShell: (id) => Effect.succeed(id === callerId ? caller : null),
      getProjectThreadRecords: () =>
        Effect.succeed({
          ...idleThreadProjection(caller),
          messages: [{ attachments: [stored] }],
        } as never),
      sendToThread: (input) =>
        Effect.sync(() => {
          sent.push(input);
          return {
            message: { attachments: [] },
            run: { id: "run:sent", status: "running" },
            delivery: "started",
          } as never;
        }),
    }),
    PendingUploadOwners.layer,
    AssetSigner.layer.pipe(Layer.provideMerge(ServerSecretStore.layer)),
  ).pipe(
    Layer.provideMerge(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-caller-run-group-attachment-" }),
    ),
    Layer.provideMerge(
      DocumentText.layer.pipe(
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  );
  return Effect.gen(function* () {
    const toolkit = yield* AttachmentToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(AttachmentHandlers.layer).pipe(
          Layer.provide(dependencies),
        ),
      ),
    );
    yield* toolkit
      .handle("t3_thread_send_attachments", {
        threadId: callerId,
        message: "See the file.",
        attachments: [stored] as never,
      })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
    expect(sent[0]).toMatchObject(fwaiRun);
  }).pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, { ...scope, fwaiRun }));
});
