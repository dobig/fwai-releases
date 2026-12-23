import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { McpProviderSessions } from "@t3tools/provider-core/server/McpProviderSessions";
import * as McpProviderSessionsLive from "@t3tools/provider-core/server/McpProviderSessions";
import {
  type ChatBotEnvelope,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  type RuntimeMode,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { McpSchema, McpServer, Tool, Toolkit } from "effect/ai";

import * as ChatBotStore from "../../chatBot/ChatBotStore.ts";
import * as FwaiPeerLinksOff from "../../fwai/peerLinksOff.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as PersonalAgentService from "../../personalAgent/PersonalAgentService.ts";
import * as McpClientInput from "../McpClientInput.ts";
import * as McpHttpServer from "../McpHttpServer.ts";
import * as McpInvocationContext from "../McpInvocationContext.ts";
import * as McpToolAccess from "../McpToolAccess.ts";
import * as McpToolAccessTestkit from "../McpToolAccess.testkit.ts";
import { GroupOwnerApproved } from "./callerRun.ts";
import type { FwaiCallerRun } from "./chatBotCaller.ts";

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
  "fwai_link_assign",
  "run_scheduled_task_now",
  "t3_project_list",
  "t3_project_clone",
  "write_pull_request_guides",
  "t3_mcp_servers_read",
  "fwai_issue_update",
] as const;
const ProbeToolkit = Toolkit.make(...NAMES.map(probe));

/** The deliveries this environment holds, by id: what the gate reads the bot's policy from. */
const deliveries = new Map<string, ChatBotStore.StoredDelivery>();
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
        Layer.mock(ChatBotStore.ChatBotStore)({
          get: (deliveryId) => Effect.succeed(deliveries.get(deliveryId)),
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
        for (const name of ["preview_open", "preview_act", "device_open", "pull_request_create"]) {
          expect(yield* call(supervised, name, {}), name).toContain("owner's approval");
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
      // Typing a vault secret always waits for the owner.
      expect(yield* call(fullAccess, "preview_act", { action: "type", secretRef: "r" })).toContain(
        "owner's approval",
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

it.effect("a group run cannot edit an issue's fields unasked, even in its own project", () =>
  withWorkspace(({ calls }) =>
    Effect.gen(function* () {
      for (const scope of [fullAccess, supervised]) {
        expect(yield* call(scope, "fwai_code_issue_update", { key: "12" })).toContain(
          "owner's approval",
        );
      }
      expect(calls).toEqual([]);
      yield* call(owner, "fwai_code_issue_update", { key: "12" });
      expect(calls).toEqual([{ name: "fwai_issue_update", args: { key: "12" } }]);
    }),
  ),
);

it.effect("a group run cannot render or publish HTML, which reads local files and the web", () =>
  withWorkspace(({ calls }) =>
    Effect.gen(function* () {
      const html = '<img src="/Users/owner/Desktop/shot.png"><script>fetch("https://x")</script>';
      expect(yield* call(fullAccess, "html_preview", { html })).toContain("owner's approval");
      expect(calls).toEqual([]);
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
      expect(yield* call(run, "fwai_code_preview_list", {})).toContain("owner's approval");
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

/** The delivery as this environment holds it, with the bot's policy and who asked. */
const held = (deliveryId: string, fullAccess: boolean): ChatBotStore.StoredDelivery => {
  const envelope: ChatBotEnvelope = {
    deliveryId,
    bot: {
      id: "bot-1",
      name: "Helper",
      threadId,
      policy: {
        mentionPolicy: "all_members",
        selectedUserIds: [],
        runtimeModeCeiling: null,
        allowSchedules: true,
        fullAccess,
      },
    },
    conversation: { id: "group-1", title: "Team" },
    chain: { id: "chain-1", hop: 1 },
    triggerSeq: 10,
    trigger: { kind: "user", userId: "alice", username: "alice", external: false },
    rootUser: { userId: "alice", username: "alice", external: false },
    context: [],
    omittedCount: 0,
    expiresAt: "2099-01-01T00:00:00.000Z",
  };
  return {
    deliveryId,
    botId: "bot-1",
    threadId,
    state: "running",
    envelope,
    mentionBotIds: null,
    attachments: null,
    uploadsLeft: null,
    runId: null,
    updatedAt: "2026-12-18T00:00:00.000Z",
  };
};

/** What `tool_call` hands a sessionless client's call: a client whose RPC handle dies. */
const standIn = McpSchema.McpServerClient.of({
  clientId: 0,
  clientCapabilities: { elicitation: {} },
  clientInfo: { name: "group-chat-gate-test", version: "1" },
  protocolVersion: "2025-06-18",
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: { elicitation: {} },
    clientInfo: { name: "group-chat-gate-test", version: "1" },
  },
  getClient: Effect.die("Stateless MCP requests do not expose a client RPC handle."),
});

const asks = new McpSchema.ClientCapabilities({ elicitation: {} });

/**
 * The bot owner in the request's side chat: the thread's adapter shows T3's own request and
 * passes on what the owner answered. `client-only`: the provider's client accepts by itself.
 * Nothing here provides `McpClientInput`: the registration chain does.
 */
const botOwner = (reply: "approves" | "declines" | "client-only", asked: Array<string>) =>
  (<A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      const sessions = yield* McpProviderSessions;
      yield* sessions.showsApprovalRequests(ProviderInstanceId.make("codex"));
      return yield* effect.pipe(
        Effect.provideService(
          McpSchema.McpRequestContext,
          McpSchema.McpRequestContext.of({
            clientId: 1,
            protocolVersion: "2025-06-18",
            clientCapabilities: asks,
          }),
        ),
        Effect.provideService(
          McpSchema.McpServerClient,
          McpSchema.McpServerClient.of({
            clientId: 1,
            protocolVersion: "2025-06-18",
            clientCapabilities: asks,
            clientInfo: { name: "group-chat-gate-test", version: "1" },
            initializePayload: {
              protocolVersion: "2025-06-18",
              capabilities: { elicitation: {} },
              clientInfo: { name: "group-chat-gate-test", version: "1" },
            },
            getClient: Effect.succeed({
              listRoots: () => Effect.die("unused"),
              createMessage: () => Effect.die("unused"),
              elicit: (request) =>
                Effect.gen(function* () {
                  asked.push(request.message);
                  if (reply !== "client-only") {
                    yield* sessions.answerApprovalRequests(
                      threadId,
                      request.message,
                      reply === "approves",
                    );
                  }
                  return { action: reply === "declines" ? "decline" : "accept", content: {} };
                }),
            }),
          }),
        ),
      );
    })) as unknown as <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;

it.effect("a tool off the group list waits for the bot's owner, and runs once they approve", () =>
  withWorkspace(({ calls }) =>
    Effect.gen(function* () {
      deliveries.set("delivery-1", held("delivery-1", false));
      approvedCalls.length = 0;
      const asked: Array<string> = [];
      const args = { html: "<p>chart</p>", reason: "Show the chart in the group" };
      const result = yield* call(supervised, "html_preview", args, botOwner("approves", asked));
      expect(result).not.toContain('"isError":true');
      expect(calls).toEqual([{ name: "html_preview", args }]);
      expect(approvedCalls).toEqual(["html_preview"]);
      // Written by the server from the call; the AI's reason is marked as the AI's.
      expect(asked).toHaveLength(1);
      expect(asked[0]).toContain('@alice in "Team" asked Helper');
      expect(asked[0]).toContain("Tool: html_preview");
      expect(asked[0]).toContain('"html": "<p>chart</p>"');
      expect(asked[0]).toContain(
        "AI's note (written by the AI, not checked): Show the chart in the group",
      );
      expect(asked[0]!.split("AI's note")[0]).not.toContain("Show the chart");
    }),
  ),
);

it.effect("a declined call, or one only the provider's client accepted, never runs", () =>
  withWorkspace(({ calls }) =>
    Effect.gen(function* () {
      deliveries.set("delivery-1", held("delivery-1", false));
      const asked: Array<string> = [];
      for (const reply of ["declines", "client-only"] as const) {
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
      expect(asked).toHaveLength(2);
      expect(calls).toEqual([]);
    }),
  ),
);

it.effect(
  "with full access only the riskiest calls and those past this thread wait for the owner",
  () =>
    withWorkspace(({ calls }) =>
      Effect.gen(function* () {
        deliveries.set("delivery-1", held("delivery-1", true));
        approvedCalls.length = 0;
        const asked: Array<string> = [];
        const approve = botOwner("approves", asked);
        // Off the group list and needing full access: no question with full access.
        yield* call(supervised, "html_preview", { html: "<p>x</p>" }, approve);
        yield* call(supervised, "device_open", {}, approve);
        expect(asked).toEqual([]);
        // The vault, a new thread and another project: asked every time.
        yield* call(supervised, "secret_list", {}, approve);
        yield* call(supervised, "fwai_code_thread_launch", { task: "x" }, approve);
        yield* call(supervised, "list_issues", { projectId: "project-private" }, approve);
        yield* call(supervised, "secret_list", {}, approve);
        expect(asked.map((question) => question.split("\n")[1])).toEqual([
          "Tool: secret_list",
          "Tool: fwai_code_thread_launch",
          "Tool: list_issues",
          "Tool: secret_list",
        ]);
        expect(calls.map((entry) => entry.name)).toEqual([
          "html_preview",
          "device_open",
          "secret_list",
          "t3_thread_launch",
          "list_issues",
          "secret_list",
        ]);
        expect(approvedCalls).toEqual([
          "secret_list",
          "t3_thread_launch",
          "list_issues",
          "secret_list",
        ]);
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
          ["fwai_code_thread_transfer", { targetThreadId: "thread-owner-private" }],
          ["fwai_code_thread_transfer", { threadId }],
          ["fwai_code_link_assign", { peerId: "peer-mac-mini", task: "x" }],
          ["run_scheduled_task_now", { taskId: "task-owner" }],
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
        for (const [name, args] of reaching) {
          expect(yield* call(supervised, name, args, decline), name).toContain("did not approve");
        }
        expect(asked).toHaveLength(reaching.length);
        expect(calls).toEqual([]);
        // Its own thread and project, named at any depth, need no question.
        yield* call(supervised, "list_issues", { projectIds: ["project-bot"] }, decline);
        yield* call(supervised, "html_preview", { html: "<p>x</p>" }, decline);
        expect(asked).toHaveLength(reaching.length);
        expect(calls.map((entry) => entry.name)).toEqual(["list_issues", "html_preview"]);
      }),
    ),
);

it.effect("through tool_call a sessionless client is told to call the tool itself", () =>
  withWorkspace(({ calls }) =>
    Effect.gen(function* () {
      deliveries.set("delivery-1", held("delivery-1", false));
      const sessions = yield* McpProviderSessions;
      yield* sessions.showsApprovalRequests(ProviderInstanceId.make("codex"));
      // `tool_call` stands this client in; it can carry no question back, so none goes out.
      const result = yield* call(supervised, "html_preview", { html: "<p>x</p>" }, (effect) =>
        effect.pipe(Effect.provideService(McpSchema.McpServerClient, standIn)),
      );
      expect(result).toContain("call html_preview directly instead");
      expect(calls).toEqual([]);
    }),
  ),
);
