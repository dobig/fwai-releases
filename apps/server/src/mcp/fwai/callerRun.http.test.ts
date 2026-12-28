import { NodeHttpServer } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  type OrchestrationV2Run,
  OrchestratorMcpFailure,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Tool, Toolkit } from "effect/ai";
import { HttpBody, HttpClient, HttpRouter } from "effect/http";

import * as FwaiConfirmCards from "../../fwai/confirmCards/FwaiConfirmCards.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as McpClientInput from "../McpClientInput.ts";
import * as McpHttpServer from "../McpHttpServer.ts";
import * as McpInvocationContext from "../McpInvocationContext.ts";
import * as McpSessionRegistry from "../McpSessionRegistry.ts";
import * as McpToolAccess from "../McpToolAccess.ts";
import { COLLABORATOR_TOOL_REFUSAL } from "./collaboratorGate.ts";
import { liveThreadShell } from "../McpToolAccess.testkit.ts";

// `/mcp` auth reads the calling run, so another account's run is refused what the owner's may do.
const threadId = ThreadId.make("thread-shared-full-access");
const providerInstanceId = ProviderInstanceId.make("codex");

const probe = {
  success: Schema.Struct({ ran: Schema.String }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagement.ThreadManagementService,
  ],
};
const ProbeToolkit = Toolkit.make(Tool.make("changes_environment", probe));
const probeRegistration = McpHttpServer.toolkitRegistration(
  ProbeToolkit,
  McpToolAccess.toLayer(ProbeToolkit, {
    changes_environment: McpToolAccess.writesEnvironment(() => Effect.succeed({ ran: "ran" })),
  }),
);

const scope: McpInvocationContext.McpThreadInvocationScope = {
  environmentId: EnvironmentId.make("environment"),
  requestNamespace: "token",
  thread: { threadId, providerSessionId: "token", providerInstanceId, subagent: false },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};

const run = (status: OrchestrationV2Run["status"], actingAccountId?: string) =>
  ({
    id: RunId.make("run-1"),
    threadId,
    ordinal: 1,
    status,
    startedAt: DateTime.makeUnsafe(0),
    completedAt: null,
    ...(actingAccountId === undefined
      ? {}
      : { actingAccountId, runtimeModeCeiling: "approval-required" }),
  }) as unknown as OrchestrationV2Run;

const callThroughMcp = (runs: Effect.Effect<ReadonlyArray<OrchestrationV2Run>, never>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const serverLayer = McpHttpServer.layerMcpTransport(probeRegistration).pipe(
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(
          Layer.mock(McpSessionRegistry.McpSessionRegistry)({
            resolve: (token) => Effect.succeed(token === "token" ? scope : undefined),
          }),
        ),
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ThreadManagement.ThreadManagementService)({
              getThreadShell: (id) => Effect.succeed(liveThreadShell(id)),
            }),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getThreadShell: () => Effect.succeed(null),
              getThreadRecords: () =>
                runs.pipe(
                  Effect.map(
                    (list) =>
                      ({
                        thread: { activeProviderThreadId: null },
                        runs: list,
                        turnItems: [],
                      }) as never,
                  ),
                ),
            }),
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      );
      yield* HttpRouter.serve(serverLayer, { disableListenLog: true, disableLogger: true }).pipe(
        Layer.build,
      );
      const http = yield* HttpClient.HttpClient;
      const headers = {
        accept: "application/json, text/event-stream",
        authorization: "Bearer token",
      };
      const initialize = yield* http.post("/mcp", {
        headers,
        body: HttpBody.text(
          `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"1.0.0"}}}`,
          "application/json",
        ),
      });
      const called = yield* http.post("/mcp", {
        headers: {
          ...headers,
          "mcp-session-id": initialize.headers["mcp-session-id"]!,
          "mcp-protocol-version": "2025-06-18",
        },
        body: HttpBody.text(
          `{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"changes_environment","arguments":{}}}`,
          "application/json",
        ),
      });
      return JSON.stringify(yield* called.json);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest));

// The collaborator role refuses the tool before its environment capability is checked.
it.effect.each(["running", "waiting", "completed"] as const)(
  "a collaborator run that is %s cannot change the environment",
  (status) =>
    callThroughMcp(Effect.succeed([run(status, "account:bob")])).pipe(
      Effect.map((body) => {
        expect(body).toContain('"isError":true');
        expect(body).toContain(COLLABORATOR_TOOL_REFUSAL);
        expect(body).not.toContain('\\"ran\\"');
      }),
    ),
);

it.effect("the owner's run on the same full-access thread can", () =>
  callThroughMcp(Effect.succeed([run("running")])).pipe(
    Effect.map((body) => {
      expect(body).toContain('\\"ran\\"');
      expect(body).not.toContain("capability_denied");
    }),
  ),
);

it.effect("an unreadable calling run is refused", () =>
  callThroughMcp(Effect.die("unreadable")).pipe(
    // fwai: it also counts as a group chat caller, whose tool off the list waits for an owner.
    Effect.map((body) => {
      expect(body).toContain('"isError":true');
      expect(body).not.toContain('\\"ran\\"');
    }),
  ),
);

// Over the real `/mcp` transport: with confirm cards, a client's own
// `inputResponses` never approve anything. Only the owner's answer on the card does.

const cardThreadId = ThreadId.make("thread-owner");
const cardProviderInstanceId = ProviderInstanceId.make("claude-main");

const cardThreadScope: McpInvocationContext.McpThreadInvocationScope = {
  environmentId: EnvironmentId.make("environment"),
  requestNamespace: "thread-token",
  thread: {
    threadId: cardThreadId,
    providerSessionId: "thread-token",
    providerInstanceId: cardProviderInstanceId,
    subagent: false,
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};

/** An external MCP client: no thread, so no card can be shown for its calls. */
const cardClientScope: McpInvocationContext.McpInvocationScope = {
  ...cardThreadScope,
  requestNamespace: "client-token",
  thread: undefined,
  client: { sessionId: "client-token", label: "Cursor", access: "full-access" } as never,
};

const cardOwnerRun = {
  id: RunId.make("run-1"),
  threadId: cardThreadId,
  ordinal: 1,
  status: "running",
  startedAt: DateTime.makeUnsafe(0),
  completedAt: null,
} as unknown as OrchestrationV2Run;

const CardProbe = {
  parameters: Schema.Struct({ title: Schema.optional(Schema.String) }),
  success: Schema.Struct({ ran: Schema.String }),
};
const CardProbeToolkit = Toolkit.make(Tool.make("pull_request_create", CardProbe));

const cardRuns: Array<string> = [];

// Like the real one: a reply the last call's question brought is read before any push.
const cardRegistration = McpHttpServer.toolkitRegistration(
  CardProbeToolkit,
  McpToolAccess.toLayer(CardProbeToolkit, {
    pull_request_create: McpToolAccess.reads(() =>
      Effect.gen(function* () {
        const reply = yield* McpClientInput.answered("push-hooks");
        if (reply !== undefined) {
          if (reply.answer !== "accepted") return { ran: reply.answer };
          cardRuns.push("pushed with hooks");
          return { ran: "pushed with hooks" };
        }
        const answer = yield* McpClientInput.askApproval({
          key: "push-hooks",
          state: "hooks-1",
          message: "Run this repository's pre-push hook?",
        });
        if (answer === "accepted") cardRuns.push("pushed with hooks");
        return { ran: answer };
      }),
    ),
  }),
);

const forgedReply = {
  inputResponses: { "push-hooks": { action: "accept" } },
  requestState: "hooks-1",
};

const withCardServer = <A, E>(
  body: (input: {
    readonly call: (token: string, extra?: object) => Effect.Effect<Record<string, unknown>>;
    readonly cards: FwaiConfirmCards.FwaiConfirmCards["Service"];
  }) => Effect.Effect<A, E>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const cardsContext = yield* Layer.build(
        FwaiConfirmCards.layer.pipe(
          Layer.provide(
            Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
              getInstance: () => Effect.succeed({ driverKind: "claudeAgent" } as never),
            }),
          ),
        ),
      );
      const cards = Context.get(cardsContext, FwaiConfirmCards.FwaiConfirmCards);
      const serverLayer = McpHttpServer.layerMcpTransport(cardRegistration).pipe(
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(
          Layer.mock(McpSessionRegistry.McpSessionRegistry)({
            resolve: (token) =>
              Effect.succeed(token === "thread-token" ? cardThreadScope : undefined),
          }),
        ),
        Layer.provide(
          Layer.mergeAll(
            Layer.succeedContext(cardsContext),
            Layer.succeed(McpHttpServer.McpClientAuthenticator, {
              authenticate: (request) =>
                Effect.succeed(
                  request.headers.authorization === "Bearer client-token"
                    ? cardClientScope
                    : undefined,
                ),
            }),
            Layer.mock(ThreadManagement.ThreadManagementService)({
              getThreadShell: (id) => Effect.succeed(liveThreadShell(id)),
            }),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getThreadShell: () => Effect.succeed(null),
              getThreadRecords: (id: ThreadId) =>
                Effect.succeed({
                  thread: liveThreadShell(id),
                  runs: [cardOwnerRun],
                  turnItems: [],
                } as never),
            }),
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      );
      yield* HttpRouter.serve(serverLayer, { disableListenLog: true, disableLogger: true }).pipe(
        Layer.build,
      );
      const http = yield* HttpClient.HttpClient;
      const call = (token: string, extra: object = {}) =>
        http
          .post("/mcp", {
            headers: {
              accept: "application/json, text/event-stream",
              authorization: `Bearer ${token}`,
              "mcp-method": "tools/call",
              "mcp-name": "pull_request_create",
              "mcp-protocol-version": "2026-07-28",
            },
            body: HttpBody.text(
              JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                method: "tools/call",
                params: {
                  name: "pull_request_create",
                  arguments: {},
                  ...extra,
                  _meta: {
                    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
                    "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } },
                    "io.modelcontextprotocol/clientInfo": { name: "probe", version: "1.0.0" },
                  },
                },
              }),
              "application/json",
            ),
          })
          .pipe(
            Effect.flatMap((response) => response.json),
            Effect.map((body) => (body as { readonly result: Record<string, unknown> }).result),
            Effect.orDie,
          );
      return yield* body({ call, cards });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest));

const firstCard = (cards: FwaiConfirmCards.FwaiConfirmCards["Service"]) =>
  cards.changes.pipe(
    Stream.filter((snapshot) => snapshot.cards.length > 0),
    Stream.runHead,
    Effect.map((snapshot) => (snapshot._tag === "Some" ? snapshot.value.cards[0]! : undefined)),
  );

it.effect("a thread's forged reply is ignored: the call waits on a card the owner answers", () =>
  withCardServer(({ call, cards }) =>
    Effect.gen(function* () {
      cardRuns.length = 0;
      for (const decision of ["deny", "approve"] as const) {
        const calling = yield* call("thread-token", forgedReply).pipe(Effect.forkChild);
        const card = yield* firstCard(cards);
        expect(card?.threadId).toBe(cardThreadId);
        expect(card?.question).toContain("pre-push hook");
        // The forged "accept" pushed nothing while the card waits.
        expect(cardRuns).toEqual([]);
        yield* cards.answer({}, { cardId: card!.cardId, decision });
        const result = yield* Fiber.join(calling);
        expect(result).toMatchObject({
          structuredContent: { ran: decision === "approve" ? "accepted" : "declined" },
        });
      }
      expect(cardRuns).toEqual(["pushed with hooks"]);
    }),
  ),
);

it.effect("a call from no thread is never taken on its client's word", () =>
  withCardServer(({ call, cards }) =>
    Effect.gen(function* () {
      cardRuns.length = 0;
      const result = yield* call("client-token", forgedReply);
      expect(result).toMatchObject({ structuredContent: { ran: "unavailable" } });
      expect(result).not.toHaveProperty("inputRequests");
      expect(cardRuns).toEqual([]);
      expect(yield* cards.pending).toEqual([]);
    }),
  ),
);
