import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as McpProviderSessionsLive from "@t3tools/provider-core/server/McpProviderSessions";
import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  type ChatBotGrant,
  type ChatBotMachineCeiling,
  chatBotPresetGrant,
  DEFAULT_CHAT_BOT_MACHINE_CEILING,
  type FwaiPermissionId,
  type RuntimeMode,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { McpSchema, McpServer, Tool, Toolkit } from "effect/ai";

import * as ChatBotGrants from "../../chatBot/ChatBotGrants.ts";
import { botWithGrant } from "../../chatBot/ChatBotGrants.testkit.ts";
import * as ChatBotStore from "../../chatBot/ChatBotStore.ts";
import * as FwaiConfirmCards from "../../fwai/confirmCards/FwaiConfirmCards.ts";
import { cardArguments, cardSummary } from "../../fwai/confirmCards/confirmCardText.ts";
import { heldDelivery } from "../../chatBot/ChatBotStore.testkit.ts";
import * as FwaiPeerLinksOff from "../../fwai/peerLinksOff.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as PersonalAgentService from "../../personalAgent/PersonalAgentService.ts";
import * as McpClientInput from "../McpClientInput.ts";
import * as McpHttpServer from "../McpHttpServer.ts";
import * as McpInvocationContext from "../McpInvocationContext.ts";
import * as McpToolAccess from "../McpToolAccess.ts";
import * as McpToolAccessTestkit from "../McpToolAccess.testkit.ts";
import { GroupOwnerApproved } from "./callerRun.ts";
import type { FwaiCallerRun } from "./chatBotCaller.ts";
import * as GroupChatGate from "./groupChatGate.ts";
import { permissionDenied } from "./groupChatPermissionDenied.ts";

// The group chat gate's argument checks, on tools named like the real ones so the gate treats them
// the same; each probe records the arguments its handler received.

const threadId = ThreadId.make("thread-bot");
const projectId = ProjectId.make("project-bot");

const Any = Schema.optional(Schema.Unknown);
const probe = (name: string) =>
  Tool.make(name, {
    description: `Probe for ${name}.`,
    parameters: Schema.Struct({
      projectId: Any,
      threadId: Any,
      environmentId: Any,
      url: Any,
      repository: Any,
      key: Any,
      target: Any,
      task: Any,
      action: Any,
      paths: Any,
      secretRef: Any,
      reuseExistingTab: Any,
      tabId: Any,
      html: Any,
      reason: Any,
      allProjects: Any,
      targetThreadId: Any,
      peerId: Any,
      pullRequests: Any,
      query: Any,
      hooks: Any,
      projectIds: Any,
      queuedRunId: Any,
      text: Any,
      number: Any,
    }),
    success: Schema.Unknown,
  });

const NAMES = [
  "list_issues",
  "read_issue",
  "list_thread_issues",
  "pull_request_read",
  "pull_request_create",
  "delegate_task",
  "orchestrator_capabilities",
  "preview_open",
  "preview_navigate",
  "preview_status",
  "preview_evaluate",
  "t3_preview_close",
  "t3_preview_list",
  "preview_act",
  "html_preview",
  "device_open",
  "secret_list",
  "t3_thread_launch",
  "t3_thread_list",
  "t3_thread_search",
  "t3_thread_transfer",
  "t3_thread_organize",
  "t3_project_delete",
  "t3_queue",
  "run_scheduled_task_now",
  "t3_project_list",
  "t3_project_clone",
  "write_pull_request_guides",
  "t3_mcp_servers_read",
  "fwai_issue_update",
  "pull_request_merge",
  "watch_pull_request",
] as const;
const ProbeToolkit = Toolkit.make(...NAMES.map(probe));

/** The deliveries this environment holds, by id: what the gate reads the bot's policy from. */
const deliveries = new Map<string, ChatBotStore.StoredDelivery>();
/** What every bot holds; a 开发 bot waits for its owner for what it lacks. */
let botGrant: ChatBotGrant = chatBotPresetGrant("developer");
/** This environment's ceiling on every bot; what a continuation is granted for once must be in it. */
let machineCeiling: ChatBotMachineCeiling = DEFAULT_CHAT_BOT_MACHINE_CEILING;
/** Whether the grants service knows the run's bot; one it does not know holds nothing. */
let botKnown = true;
/** What the owner allowed once past the ceiling on this environment, for any continuation. */
let allowedOnce: ReadonlySet<FwaiPermissionId> = new Set();
/** Calls a handler ran with the owner's approval. */
const approvedCalls: Array<string> = [];

const layerProbe = (calls: Array<{ name: string; args: unknown }>, workspaceRoot: string) => {
  const handlers = Object.fromEntries(
    NAMES.map((name) => [
      name,
      McpToolAccess.reads((args: unknown) =>
        Effect.gen(function* () {
          // Like the real one: a push hook asks its own question once the call may go ahead.
          if (name === "pull_request_create" && (args as { readonly hooks?: unknown }).hooks) {
            const hooks = yield* McpClientInput.askApproval({
              key: "push-hooks",
              state: "hooks-1",
              message: "Run this repository's pre-push hook?",
            });
            if (hooks !== "accepted") return { hooks };
          }
          if (yield* GroupOwnerApproved) approvedCalls.push(name);
          calls.push({ name, args });
          // A preview opens a tab and says which.
          const url = (args as { readonly url?: string }).url;
          const tabId = url === "https://second.example" ? "tab-second" : "tab-opened";
          return name === "preview_open" ? { ...(args as object), tabId } : args;
        }),
      ),
    ]),
  );
  return McpHttpServer.toolkitRegistration(
    ProbeToolkit,
    McpToolAccess.toLayer(ProbeToolkit, handlers as never),
  ).pipe(
    Layer.provide(Layer.succeed(FwaiPeerLinksOff.DisabledMcpTools, new Set<string>())),
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(
      Layer.mergeAll(
        McpToolAccessTestkit.liveThreadsLayer,
        Layer.mock(PersonalAgentService.PersonalAgentService)({ isRequestThread: () => false }),
        Layer.mock(ProjectStore.ProjectStoreV2)({
          getShell: () => Effect.succeedSome({ id: projectId, workspaceRoot } as never),
        }),
        // A thread the request's work launched, an owner thread it messaged first, two queued runs.
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getThreadShell: (id) =>
            Effect.succeed({
              projectId: id === threadId ? projectId : ProjectId.make("project-other"),
            } as never),
          getThreadRecords: (id) =>
            Effect.succeed(
              (id === ThreadId.make("thread-launched")
                ? { thread: { originBotDeliveryId: "delivery-1" }, runs: [] }
                : {
                    thread: {},
                    runs:
                      id === ThreadId.make("thread-owner-empty")
                        ? [{ id: "run-sent", originBotDeliveryId: "delivery-1" }]
                        : [],
                  }) as never,
            ),
          getRun: (_thread, runId) =>
            Effect.succeed(
              (runId === "run-ours"
                ? { id: runId, status: "queued", originBotDeliveryId: "delivery-1" }
                : runId === "run-owners"
                  ? { id: runId, status: "queued" }
                  : undefined) as never,
            ),
        }),
        Layer.mock(ChatBotGrants.ChatBotGrants)({
          ceiling: Effect.sync(() => ({ ceiling: machineCeiling, isDefault: false })),
          onceAllowed: () => Effect.sync(() => allowedOnce),
          effective: (botId) =>
            Effect.succeed(
              botKnown
                ? ChatBotGrants.effectiveOf(
                    botWithGrant(botId, botGrant),
                    DEFAULT_CHAT_BOT_MACHINE_CEILING,
                  )
                : undefined,
            ),
        }),
        Layer.mock(ChatBotStore.ChatBotStore)({
          // A run's request is open here unless a test holds another.
          get: (deliveryId) =>
            Effect.succeed(deliveries.get(deliveryId) ?? held(deliveryId, false)),
          // Someone other than the bot's owner (olivia) asked: alice.
          bots: Effect.succeed([{ id: "bot-1", ownerUserId: "olivia" } as never]),
        }),
      ),
    ),
    Layer.provideMerge(NodeServices.layer),
    // The gate reads the owner's answers where the provider adapters leave them.
    Layer.provideMerge(McpProviderSessionsLive.layer),
  );
};

const client = McpSchema.McpServerClient.of({
  clientId: 1,
  clientCapabilities: {},
  clientInfo: { name: "group-chat-gate-test", version: "1.0.0" },
  protocolVersion: "2025-06-18",
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "group-chat-gate-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

const scopeOf = (runtimeMode: RuntimeMode | undefined, delivery = "delivery-1") => {
  const fwaiRun: FwaiCallerRun | undefined =
    runtimeMode === undefined
      ? undefined
      : {
          originBotDeliveryId: delivery,
          botDeliveryId: "delivery-1",
          groupChat: { threadId, projectId, worktreePath: null, runtimeMode },
        };
  return {
    environmentId: EnvironmentId.make("environment-gate"),
    requestNamespace: "session-gate",
    thread: {
      threadId,
      providerSessionId: "session-gate",
      providerInstanceId: ProviderInstanceId.make("codex"),
    },
    client: undefined,
    capabilities: new Set<McpInvocationContext.McpCapability>(),
    issuedAt: 1,
    ...(fwaiRun === undefined ? {} : { fwaiRun }),
  };
};

const call = (
  scope: McpInvocationContext.McpInvocationScope,
  name: string,
  args: Record<string, unknown>,
  asked: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R> = (effect) => effect,
) =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    return JSON.stringify(
      yield* server
        .callTool({ name, arguments: args })
        .pipe(
          asked,
          Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
          Effect.provideService(McpSchema.McpServerClient, client),
          Effect.result,
        ),
    );
  });

const withWorkspace = <A, E, R>(
  body: (input: {
    readonly root: string;
    readonly calls: Array<{ name: string; args: unknown }>;
  }) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "group-chat-gate-" });
    const outside = yield* fs.makeTempDirectoryScoped({ prefix: "group-chat-secret-" });
    yield* fs.writeFileString(`${root}/report.txt`, "ok");
    yield* fs.writeFileString(`${outside}/id_ed25519`, "secret");
    // A link inside the checkout to a file outside it is outside too.
    yield* fs.symlink(`${outside}/id_ed25519`, `${root}/innocent.txt`);
    const calls: Array<{ name: string; args: unknown }> = [];
    return yield* body({ root, calls }).pipe(Effect.provide(layerProbe(calls, root)));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

const fullAccess = scopeOf("full-access");
const supervised = scopeOf("approval-required");
const owner = scopeOf(undefined);

it.effect("a group run stays in this environment, thread and project", () =>
  withWorkspace(({ calls }) =>
    Effect.gen(function* () {
      const refused = [
        ["list_thread_issues", { threadId: "thread-owner-private" }],
        ["list_issues", { projectId: "project-private" }],
        ["read_issue", { url: "https://github.com/acme/private/issues/1" }],
        ["pull_request_read", { repository: "acme/private" }],
        ["pull_request_read", { environmentId: "environment-other" }],
        ["orchestrator_capabilities", { environmentId: "environment-other" }],
        ["delegate_task", { task: "x", target: { environmentId: "environment-other" } }],
        ["delegate_task", { task: "x", target: '{"environmentId":"environment-other"}' }],
      ] as const;
      for (const [name, args] of refused) {
        const result = yield* call(fullAccess, name, args);
        expect(result, name).toContain('"isError":true');
      }
      expect(calls).toEqual([]);
      // The same calls from the owner's own run reach the handlers.
      for (const [name, args] of refused) yield* call(owner, name, args);
      expect(calls).toHaveLength(refused.length);
    }),
  ),
);

it.effect("a group run's issue calls are pinned to its project; its previews open a new tab", () =>
  withWorkspace(({ calls }) =>
    Effect.gen(function* () {
      yield* call(fullAccess, "list_issues", {});
      yield* call(fullAccess, "read_issue", { key: "12" });
      yield* call(fullAccess, "preview_open", { reuseExistingTab: true });
      yield* call(fullAccess, "list_thread_issues", { threadId });
      expect(calls).toEqual([
        { name: "list_issues", args: { projectId } },
        { name: "read_issue", args: { key: "12", projectId } },
        { name: "preview_open", args: { reuseExistingTab: false } },
        { name: "list_thread_issues", args: { threadId } },
      ]);
    }),
  ),
);

it.effect(
  "below full access a group run's browser, device and outward writes wait for the owner",
  () =>
    withWorkspace(({ calls }) =>
      Effect.gen(function* () {
        for (const [name, args] of [
          ["preview_open", {}],
          ["preview_act", { action: "click" }],
          ["device_open", {}],
          ["pull_request_create", {}],
        ] as const) {
          expect(yield* call(supervised, name, args), name).toContain("owner's approval");
        }
        expect(yield* call(supervised, "list_issues", {})).not.toContain('"isError":true');
        expect(calls.map((entry) => entry.name)).toEqual(["list_issues"]);
      }),
    ),
);

it.effect("a group run uploads only files inside its checkout, never through a link out", () =>
  withWorkspace(({ root, calls }) =>
    Effect.gen(function* () {
      const upload = (paths: ReadonlyArray<string>) =>
        call(fullAccess, "preview_act", { action: "upload", paths });
      expect(yield* upload(["/etc/hosts"])).toContain("checkout");
      expect(yield* upload([`${root}/innocent.txt`])).toContain("checkout");
      expect(yield* upload([`${root}/../${root.split("/").at(-1)}/report.txt`])).not.toContain(
        '"isError":true',
      );
      // Typing a vault secret needs fwai.secrets.use, which the bot asks for apart.
      expect(yield* call(fullAccess, "preview_act", { action: "type", secretRef: "r" })).toContain(
        "permission_denied",
      );
      expect(calls).toHaveLength(1);
      expect(Option.isSome(Option.fromUndefinedOr(calls[0]))).toBe(true);
    }),
  ),
);

it.effect("a group run browses by url, and reuses only the tabs it opened", () =>
  withWorkspace(({ calls }) =>
    Effect.gen(function* () {
      expect(yield* call(fullAccess, "preview_open", { url: "https://example.com" })).not.toContain(
        '"isError":true',
      );
      expect(
        yield* call(fullAccess, "preview_navigate", { tabId: "tab-opened", url: "https://a.b" }),
      ).not.toContain('"isError":true');
      // The owner's tab is not the group's to reuse.
      expect(yield* call(fullAccess, "preview_open", { tabId: "tab-owner" })).toContain(
        "reuse preview tabs it opened",
      );
      expect(yield* call(fullAccess, "preview_open", { tabId: "tab-opened" })).not.toContain(
        '"isError":true',
      );
      expect(calls).toEqual([
        { name: "preview_open", args: { url: "https://example.com", reuseExistingTab: false } },
        { name: "preview_navigate", args: { tabId: "tab-opened", url: "https://a.b" } },
        { name: "preview_open", args: { tabId: "tab-opened" } },
      ]);
    }),
  ),
);

it.effect("a default bot edits an issue in its own project under full access only", () =>
  withWorkspace(({ calls }) =>
    Effect.gen(function* () {
      expect(yield* call(supervised, "fwai_code_issue_update", { key: "12" })).toContain(
        "owner's approval",
      );
      expect(calls).toEqual([]);
      yield* call(fullAccess, "fwai_code_issue_update", { key: "12" });
      expect(calls).toEqual([
        { name: "fwai_issue_update", args: { key: "12", projectId: "project-bot" } },
      ]);
    }),
  ),
);

it.effect("a default bot renders HTML in any mode: output is on by default", () =>
  withWorkspace(({ calls }) =>
    Effect.gen(function* () {
      yield* call(supervised, "html_preview", { html: "<p>x</p>" });
      expect(calls.map((entry) => entry.name)).toEqual(["html_preview"]);
    }),
  ),
);

it.effect("a group run's preview tools reach only tabs it opened, never the owner's latest", () =>
  withWorkspace(({ calls }) =>
    Effect.gen(function* () {
      const run = scopeOf("full-access", "delivery-tabs");
      // Before it opens one, a tab-less call would land on the owner's latest tab.
      expect(yield* call(run, "preview_status", {})).toContain("preview_open first");
      expect(yield* call(run, "preview_evaluate", { tabId: "tab-owner" })).toContain(
        "only use preview tabs it opened",
      );
      expect(yield* call(run, "fwai_code_preview_close", { tabId: "tab-owner" })).toContain(
        "only use preview tabs it opened",
      );
      expect(yield* call(run, "fwai_code_preview_list", {})).toContain("permission_denied");
      expect(calls).toEqual([]);

      yield* call(run, "preview_open", { url: "https://example.com" });
      yield* call(run, "preview_status", {});
      yield* call(run, "preview_evaluate", { tabId: "tab-opened" });
      expect(calls.slice(1)).toEqual([
        { name: "preview_status", args: { tabId: "tab-opened" } },
        { name: "preview_evaluate", args: { tabId: "tab-opened" } },
      ]);

      // Two tabs of its own: it has to say which.
      yield* call(run, "preview_open", { url: "https://second.example" });
      expect(yield* call(run, "preview_status", {})).toContain("Pass tabId");
      // Another delivery's tabs are not this one's.
      expect(
        yield* call(scopeOf("full-access", "delivery-other"), "preview_status", {
          tabId: "tab-opened",
        }),
      ).toContain("only use preview tabs it opened");
    }),
  ),
);

const held = (deliveryId: string, fullAccess: boolean) =>
  heldDelivery(deliveryId, threadId, fullAccess);

/**
 * The bot owner answering the call's confirm card. The card's text is written as the service
 * writes it, from the call, never from what the AI says it does.
 */
const botOwner = (reply: "approves" | "declines", asked: Array<string>) =>
  (<A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provideService(
        FwaiConfirmCards.FwaiConfirmCards,
        FwaiConfirmCards.FwaiConfirmCards.of({
          confirm: (input) =>
            Effect.sync(() => {
              const shown = cardArguments(input.tool, input.args);
              asked.push(
                cardSummary({
                  tool: input.tool,
                  permissions: input.permissions,
                  requester: input.caller.requester,
                  question: input.question,
                  need: input.need,
                  arguments: shown.arguments,
                  note: shown.note,
                }),
              );
              return reply === "approves" ? "approved" : "denied";
            }),
          openStanding: () => Effect.die("unused"),
          release: () => Effect.void,
          answer: () => Effect.void,
          subscribe: () => Stream.empty,
          withdraw: () => Effect.void,
          withdrawByDelivery: () => Effect.void,
          withdrawByThread: () => Effect.void,
          pending: Effect.succeed([]),
          endOf: () => Effect.succeed(null),
          changes: Stream.empty,
          waits: Stream.empty,
        }),
      ),
    )) as unknown as <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;

it.effect("a tool off the group list waits for the bot's owner, and runs once they approve", () =>
  withWorkspace(({ calls }) =>
    Effect.gen(function* () {
      deliveries.set("delivery-1", held("delivery-1", false));
      approvedCalls.length = 0;
      const asked: Array<string> = [];
      const args = { target: "iPhone", reason: "Show the chart in the group" };
      const result = yield* call(supervised, "device_open", args, botOwner("approves", asked));
      expect(result).not.toContain('"isError":true');
      expect(calls).toEqual([{ name: "device_open", args }]);
      expect(approvedCalls).toEqual(["device_open"]);
      // Written by the server from the call; the AI's reason is marked as the AI's.
      expect(asked).toHaveLength(1);
      expect(asked[0]).toContain('@alice in "Team" asked Helper');
      expect(asked[0]).toContain("Tool: device_open");
      expect(asked[0]).toContain('"target": "iPhone"');
      expect(asked[0]).toContain(
        "AI's note (written by the AI, not checked): Show the chart in the group",
      );
      expect(asked[0]!.split("AI's note")[0]).not.toContain("Show the chart");
    }),
  ),
);

it.effect("its bot's own thread is never archived, the owner is not even asked", () =>
  withWorkspace(({ calls }) =>
    Effect.gen(function* () {
      deliveries.set("delivery-1", held("delivery-1", true));
      const asked: Array<string> = [];
      const result = yield* call(
        supervised,
        "fwai_code_thread_organize",
        { action: "archive", threadId },
        botOwner("approves", asked),
      );
      expect(result).toContain("cannot archive, unarchive or delete its bot's own thread");
      expect(asked).toEqual([]);
      expect(calls).toEqual([]);
    }),
  ),
);

it.effect("its bot's project is never deleted, the owner is not even asked", () =>
  withWorkspace(({ calls }) =>
    Effect.gen(function* () {
      deliveries.set("delivery-1", held("delivery-1", true));
      const asked: Array<string> = [];
      // Compared as the tool's schema decodes it: padded, it is still the bot's project.
      const result = yield* call(
        supervised,
        "fwai_code_project_delete",
        { projectId: ` ${projectId} ` },
        botOwner("approves", asked),
      );
      expect(result).toContain("nor the project it is in");
      expect(asked).toEqual([]);
      expect(calls).toEqual([]);
      // Another project's deletion needs fwai.projects.delete: denied, for the bot to ask apart.
      const other = yield* call(
        supervised,
        "fwai_code_project_delete",
        { projectId: "project-other" },
        botOwner("approves", asked),
      );
      expect(other).toContain("permission_denied");
      expect(asked).toEqual([]);
      expect(calls).toEqual([]);
    }),
  ),
);

it.effect("merge_back goes only into a thread its work opened, never one it only messaged", () =>
  withWorkspace(({ calls }) =>
    Effect.gen(function* () {
      deliveries.set("delivery-1", held("delivery-1", true));
      for (const target of ["thread-owner-empty", ` ${threadId} `]) {
        const result = yield* call(fullAccess, "fwai_code_thread_transfer", {
          action: "merge_back",
          targetThreadId: target,
        });
        expect(result, target).toContain("can merge only into a thread this request's own work");
      }
      expect(calls).toEqual([]);
      const opened = yield* call(fullAccess, "fwai_code_thread_transfer", {
        action: "merge_back",
        targetThreadId: "thread-launched",
      });
      expect(opened).not.toContain("can merge only into");
    }),
  ),
);

it.effect("a request that ended, or that this environment does not hold, does nothing more", () =>
  withWorkspace(({ calls }) =>
    Effect.gen(function* () {
      deliveries.set("delivery-1", heldDelivery("delivery-1", threadId, true, "cancelled"));
      const result = yield* call(fullAccess, "fwai_code_thread_list", {});
      expect(result).toContain("has ended or is not held here");
      expect(calls).toEqual([]);
      // The owner's own runs are not held to any request.
      yield* call(owner, "fwai_code_thread_list", {});
      expect(calls).toHaveLength(1);
    }),
  ),
);

it.effect("a group run edits, steers with or starts only its own request's queued messages", () =>
  withWorkspace(({ calls }) =>
    Effect.gen(function* () {
      deliveries.set("delivery-1", held("delivery-1", true));
      for (const action of ["edit", "promote_to_steer", "start_now", "retry_prepare"]) {
        const result = yield* call(fullAccess, "fwai_code_queue", {
          action,
          threadId,
          queuedRunId: " run-owners ",
          text: "Do something else.",
        });
        expect(result, action).toContain("only messages queued by its own account and request");
      }
      expect(calls).toEqual([]);
      const own = yield* call(fullAccess, "fwai_code_queue", {
        action: "edit",
        threadId,
        queuedRunId: "run-ours",
        text: "Do something else.",
      });
      expect(own).not.toContain("only messages queued by");
    }),
  ),
);

it.effect("a declined call never runs", () =>
  withWorkspace(({ calls }) =>
    Effect.gen(function* () {
      deliveries.set("delivery-1", held("delivery-1", false));
      const asked: Array<string> = [];
      for (const reply of ["declines"] as const) {
        const result = yield* call(
          supervised,
          "device_open",
          { target: "iPhone" },
          botOwner(reply, asked),
        );
        expect(result, reply).toContain('"isError":true');
        expect(result, reply).toContain("did not approve this");
        expect(result, reply).toContain("Tell the group in one line");
      }
      expect(asked).toHaveLength(1);
      expect(calls).toEqual([]);
    }),
  ),
);

it.effect(
  "in a full-access side chat what the bot holds runs unasked; past this thread waits; the rest is denied",
  () =>
    withWorkspace(({ calls }) =>
      Effect.gen(function* () {
        // The policy frozen into the delivery decides nothing.
        deliveries.set("delivery-1", held("delivery-1", true));
        approvedCalls.length = 0;
        const asked: Array<string> = [];
        const approve = botOwner("approves", asked);
        yield* call(fullAccess, "html_preview", { html: "<p>x</p>" }, approve);
        yield* call(fullAccess, "device_open", {}, approve);
        expect(asked).toEqual([]);
        // The vault and a new thread are not held: denied, never waited on in the call.
        for (const [name, args] of [
          ["secret_list", {}],
          ["fwai_code_thread_launch", { task: "x" }],
        ] as const) {
          const denied = yield* call(fullAccess, name, args, approve);
          expect(denied, name).toContain('"code":"permission_denied"');
          expect(denied, name).toContain('"requestable":true');
        }
        // Held, but another project: the owner confirms it every time.
        yield* call(fullAccess, "list_issues", { projectId: "project-private" }, approve);
        expect(asked.map((question) => question.split("\n")[1])).toEqual([
          "Needs: Reach a project other than this thread's",
        ]);
        expect(calls.map((entry) => entry.name)).toEqual([
          "html_preview",
          "device_open",
          "list_issues",
        ]);
        expect(approvedCalls).toEqual(["list_issues"]);
      }),
    ),
);

it.effect(
  "full access never lets a call reach past this thread, or a tool it does not know, unasked",
  () =>
    withWorkspace(({ calls }) =>
      Effect.gen(function* () {
        deliveries.set("delivery-1", held("delivery-1", true));
        const asked: Array<string> = [];
        const decline = botOwner("declines", asked);
        const reaching = [
          ["fwai_code_thread_list", { allProjects: true }],
          ["fwai_code_thread_list", {}],
          ["fwai_code_thread_search", { query: "salary" }],
          ["fwai_code_thread_transfer", { action: "status", threadId }],
          ["fwai_code_project_list", {}],
          ["fwai_code_project_clone", { url: "https://github.com/acme/private" }],
          [
            "write_pull_request_guides",
            { pullRequests: [{ url: "https://github.com/acme/x/pull/1" }] },
          ],
          ["fwai_code_mcp_servers_read", {}],
          ["fwai_code_preview_list", {}],
          ["delegate_task", { task: "x", target: { assignee: { threadIds: ["thread-other"] } } }],
          ["list_issues", { projectIds: ["project-bot", "project-private"] }],
        ] as const;
        // What the bot does not hold is denied; what it holds but reaches past here is confirmed.
        const confirmed = new Set(["delegate_task", "list_issues", "write_pull_request_guides"]);
        for (const [name, args] of reaching) {
          expect(yield* call(supervised, name, args, decline), name).toContain(
            confirmed.has(name) ? "did not approve" : "permission_denied",
          );
        }
        expect(asked).toHaveLength(confirmed.size);
        // Never asked: linked threads no bot may use (not even offered), and the owner's own
        // scheduled tasks.
        expect(
          yield* call(supervised, "fwai_code_link_assign", { peerId: "peer-mac-mini", task: "x" }),
        ).toContain("not found");
        expect(
          yield* call(supervised, "run_scheduled_task_now", { taskId: "task-owner" }, decline),
        ).toContain('"isError":true');
        expect(asked).toHaveLength(confirmed.size);
        expect(calls).toEqual([]);
        // Its own thread and project, named at any depth, need no question.
        yield* call(supervised, "list_issues", { projectIds: ["project-bot"] }, decline);
        yield* call(supervised, "html_preview", { html: "<p>x</p>" }, decline);
        expect(asked).toHaveLength(confirmed.size);
        expect(calls.map((entry) => entry.name)).toEqual(["list_issues", "html_preview"]);
      }),
    ),
);

// fwai: what the bot lacks is denied in the call, never waited on (the permissions design §7).

const deniedOf = (text: string) =>
  (
    JSON.parse(text) as {
      success: { structuredContent: { code: string; requestable: boolean; hint: string } };
    }
  ).success.structuredContent;

it.effect("a 开发 bot merges and watches a member's pull request in full access, unasked", () =>
  withWorkspace(({ calls }) =>
    Effect.gen(function* () {
      deliveries.set("delivery-1", held("delivery-1", true));
      // The branch's own pull request; alice asked, not olivia, the bot's owner.
      const pr = { number: 1 };
      yield* call(fullAccess, "pull_request_merge", pr);
      yield* call(fullAccess, "watch_pull_request", pr);
      expect(calls.map((entry) => entry.name)).toEqual([
        "pull_request_merge",
        "watch_pull_request",
      ]);
      botGrant = chatBotPresetGrant("standard");
      yield* Effect.gen(function* () {
        expect(deniedOf(yield* call(fullAccess, "pull_request_merge", pr)).code).toBe(
          "permission_denied",
        );
        expect(deniedOf(yield* call(fullAccess, "watch_pull_request", pr)).code).toBe(
          "permission_denied",
        );
      }).pipe(Effect.ensuring(Effect.sync(() => (botGrant = chatBotPresetGrant("developer")))));
      expect(calls).toHaveLength(2);
    }),
  ),
);

it.effect("a call the bot lacks says what it needs and whether the bot may ask", () =>
  withWorkspace(({ calls }) =>
    Effect.gen(function* () {
      deliveries.set("delivery-1", held("delivery-1", true));
      const developer = deniedOf(yield* call(fullAccess, "secret_list", {}));
      expect(developer).toMatchObject({ code: "permission_denied", requestable: true });
      expect(developer.hint).toContain("fwai_code_permission_request");
      // A delegated task is told to hand it to its parent.
      const child = scopeOf("full-access");
      const childRun = { ...child, thread: { ...child.thread, subagent: true } };
      expect(deniedOf(yield* call(childRun, "secret_list", {})).hint).toContain(
        "report this refusal",
      );
      // 普通 never asks; nor does a request a schedule started.
      botGrant = chatBotPresetGrant("standard");
      expect(deniedOf(yield* call(fullAccess, "secret_list", {})).requestable).toBe(false);
      botGrant = chatBotPresetGrant("developer");
      const scheduled = held("delivery-1", true);
      deliveries.set("delivery-1", {
        ...scheduled,
        envelope: {
          ...scheduled.envelope,
          trigger: { kind: "schedule", scheduleId: "task-1", scheduleName: "Daily" },
        },
      });
      expect(deniedOf(yield* call(fullAccess, "secret_list", {})).requestable).toBe(false);
      expect(calls).toEqual([]);
    }),
  ),
);

it.effect(
  "a continuation holds what its owner granted once, within the ceiling, while it is open",
  () =>
    withWorkspace(({ calls }) =>
      Effect.gen(function* () {
        const base = held("delivery-1", true);
        const continuation = {
          ...base,
          envelope: {
            ...base.envelope,
            continuation: {
              requestId: "card-1",
              ofDeliveryId: "delivery-0",
              grantedOnce: ["fwai.secrets.list" as const],
              grantedAlways: [],
              afterSeq: 11,
            },
          },
        };
        deliveries.set("delivery-1", continuation);
        yield* call(fullAccess, "secret_list", {});
        expect(calls.map((entry) => entry.name)).toEqual(["secret_list"]);
        // Past this environment's ceiling it is not held, whatever the relay granted.
        machineCeiling = {
          fwai: DEFAULT_CHAT_BOT_MACHINE_CEILING.fwai.filter((id) => id !== "fwai.secrets.list"),
          mcpServers: [],
        };
        expect(yield* call(fullAccess, "secret_list", {})).toContain("permission_denied");
        // Unless the owner allowed it here for this once, which only the relay's word never is.
        allowedOnce = new Set(["fwai.secrets.list"]);
        yield* call(fullAccess, "secret_list", {}).pipe(
          Effect.ensuring(Effect.sync(() => (allowedOnce = new Set()))),
        );
        expect(calls.map((entry) => entry.name)).toEqual(["secret_list", "secret_list"]);
        machineCeiling = DEFAULT_CHAT_BOT_MACHINE_CEILING;
        // A bot the grants service does not know holds nothing, its once-grant included.
        botKnown = false;
        const unknown = yield* call(fullAccess, "secret_list", {}).pipe(
          Effect.ensuring(Effect.sync(() => (botKnown = true))),
        );
        expect(unknown).toContain("permission_denied");
        // Ended: nothing it was granted is held any more.
        deliveries.set("delivery-1", { ...continuation, state: "done" });
        expect(yield* call(fullAccess, "secret_list", {})).toContain("has ended");
        expect(calls).toHaveLength(2);
      }),
    ),
);

it.effect("a run in the bot's own thread or from a schedule is never told it may ask", () =>
  Effect.gen(function* () {
    const base = held("delivery-1", true);
    const scheduled = {
      ...base,
      envelope: {
        ...base.envelope,
        trigger: { kind: "schedule" as const, scheduleId: "task-1", scheduleName: "Daily" },
      },
    };
    const projections = (botDeliveryId: string | undefined) =>
      Option.some({
        getThreadRecords: () =>
          Effect.succeed({
            thread: undefined,
            runs: botDeliveryId === undefined ? [] : [{ botDeliveryId }],
          }),
      } as unknown as ProjectionStore.ProjectionStoreV2["Service"]);
    const services = (botDeliveryId?: string) =>
      ({
        ...Object.fromEntries(
          [
            "projects",
            "fileSystem",
            "path",
            "schedules",
            "grants",
            "scheduleHook",
            "gatewayAuth",
            "content",
            "scheduledTasks",
          ].map((key) => [key, Option.none()]),
        ),
        deliveries: Option.some({} as ChatBotStore.ChatBotStore["Service"]),
        projections: projections(botDeliveryId),
      }) as unknown as GroupChatGate.GroupChatGateServices;
    const asks = { requestable: true };
    expect(yield* GroupChatGate.runRequestable(asks, base, services())).toBe(true);
    expect(yield* GroupChatGate.runRequestable(asks, scheduled, services())).toBe(false);
    // Its own run is in the bound thread: no side chat for an approval to continue in.
    expect(yield* GroupChatGate.runRequestable(asks, base, services("delivery-1"))).toBe(false);
    expect(yield* GroupChatGate.runRequestable({ requestable: false }, base, services())).toBe(
      false,
    );
  }),
);

it("tells a run not to ask for what its owner declined for a while", () => {
  const snoozed = new Map([["fwai.pulls.merge" as const, "2027-01-22T00:00:00.000Z"]]);
  const facts = { requestable: true, subagent: false, snoozed };
  const merge = permissionDenied("pull_request_merge", {}, ["fwai.pulls.merge"], facts);
  expect(merge.requestable).toBe(false);
  expect(merge.hint).toContain("declined fwai.pulls.merge until 2027-01-22");
  // The call needs all it lacks, so one snoozed among them is enough not to ask, until the latest.
  const later = new Map([...snoozed, ["fwai.issues.read" as const, "2027-02-03T00:00:00.000Z"]]);
  const both = permissionDenied(
    "pull_request_merge",
    {},
    ["fwai.pulls.merge", "fwai.issues.read", "fwai.pulls.read"],
    { ...facts, snoozed: later },
  );
  expect(both.requestable).toBe(false);
  expect(both.hint).toContain("declined fwai.pulls.merge, fwai.issues.read until 2027-02-03");
  expect(permissionDenied("pull_request_merge", {}, ["fwai.pulls.read"], facts).requestable).toBe(
    true,
  );
});
