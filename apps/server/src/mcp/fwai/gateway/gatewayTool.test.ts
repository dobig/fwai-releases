// fwai_gateway from the tool call through FwaiGatewayAccount to the real FwaiGatewayAuth and
// server settings, against an in-memory llm_gateway: routing turns on and off, the device sign-in
// connects and disconnects, and quota and colleagues are read by the app the message came from,
// never by this environment or another client.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  AuthSessionId,
  type FwaiClientAction,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import { makeFakeFwaiGateway } from "@t3tools/shared/testing/fwaiGatewayFake";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { McpServer } from "effect/ai";
import * as TestClock from "effect/testing/TestClock";

import * as FwaiMcpToolList from "../../../../testkit/fwai/FwaiMcpToolList.ts";
import * as ServerSecretStore from "../../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../../config.ts";
import * as FwaiClientActions from "../../../fwai/clientActions/FwaiClientActions.ts";
import * as FwaiGatewayAuth from "../../../fwaiGateway/FwaiGatewayAuth.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../../../persistence/Sqlite.ts";
import * as ManagedPolicy from "../../../policy/ManagedPolicy.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import type { FwaiCallerRun } from "../chatBotCaller.ts";
import * as GatewayHandlers from "./handlers.ts";
import { GatewayToolkit } from "./tools.ts";

const threadId = ThreadId.make("thread:gateway-tool");
const GATEWAY = "https://api.fwaii.com";
const fakeGateway = () =>
  makeFakeFwaiGateway((request) => {
    const path = request.path.split("?")[0] ?? "";
    if (path === "/oauth/device/code") {
      return {
        status: 200,
        body: {
          device_code: "device-1",
          user_code: "ABCD-EFGH",
          verification_uri: `${GATEWAY}/device`,
          verification_uri_complete: `${GATEWAY}/device?code=ABCD-EFGH`,
          expires_in: 600,
          interval: 1,
        },
      };
    }
    if (path === "/oauth/token") {
      const refreshed = (request.body as { grant_type?: string }).grant_type === "refresh_token";
      return {
        status: 200,
        body: {
          token_type: "Bearer",
          access_token: refreshed ? "env-access-2" : "env-access",
          refresh_token: refreshed ? "env-refresh-2" : "env-refresh",
          expires_in: 3600,
        },
      };
    }
    if (path === "/v1/auth/introspect")
      return {
        status: 200,
        body: { active: true, username: "ada", fwai_access: { allowed: true } },
      };
    if (path === "/v1/account/logout") return { status: 204 };
    return { status: 404, body: { error: "not_found" } };
  });

/**
 * Runs `test` against fresh stores and a fake gateway. The pending sign-in lives in the auth
 * layer's scope, so the whole test runs inside it.
 */
const withGateway = <A, E, R>(
  options: {
    /** Who started the run; by default a message from the web client `session-web`. */
    readonly fwaiRun?: FwaiCallerRun | null;
  },
  test: (gateway: ReturnType<typeof fakeGateway>) => Effect.Effect<A, E, R>,
) => {
  const gateway = fakeGateway();
  const foundation = Layer.mergeAll(
    SqlitePersistence.layerMemory,
    ServerConfig.layerTest(process.cwd(), { prefix: "t3-gateway-tool-" }),
  ).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));
  const stores = ServerSecretStore.layer.pipe(Layer.provideMerge(foundation));
  const settings = ServerSettings.layer.pipe(Layer.provide(ManagedPolicy.layerTest()));
  const services = Layer.mergeAll(
    FwaiGatewayAuth.layer.pipe(Layer.provideMerge(settings)),
    Layer.succeed(ThreadManagementService.ThreadManagementService, {
      getThreadShell: (id: ThreadId) =>
        Effect.succeed({ ...liveThreadShell(id), projectId: ProjectId.make("project:gateway") }),
    } as Partial<
      ThreadManagementService.ThreadManagementService["Service"]
    > as ThreadManagementService.ThreadManagementService["Service"]),
    Layer.succeed(McpInvocationContext.McpInvocationContext, {
      environmentId: EnvironmentId.make("environment:gateway-tool"),
      requestNamespace: "provider:gateway-tool",
      thread: {
        threadId,
        providerSessionId: "provider:gateway-tool",
        providerInstanceId: ProviderInstanceId.make("codex"),
      },
      client: undefined,
      capabilities: new Set(["orchestration" as const]),
      issuedAt: 0,
      ...(options.fwaiRun === null
        ? {}
        : { fwaiRun: options.fwaiRun ?? { originClientSessionId: "session-web" } }),
    }),
    FwaiClientActions.layer,
  ).pipe(Layer.provideMerge(gateway.layer));
  const handlers = McpToolAccess.HandlersLayer.layer(GatewayHandlers.layer).pipe(
    Layer.provideMerge(services),
  );
  return test(gateway).pipe(
    Effect.provide(handlers.pipe(Layer.provideMerge(stores))),
    Effect.scoped,
  );
};

const callGateway = (params: Record<string, unknown>) =>
  Effect.gen(function* () {
    const toolkit = yield* GatewayToolkit;
    const results = yield* toolkit
      .handle("fwai_gateway", params as never)
      .pipe(Stream.unwrap, Stream.runCollect);
    const result = (results.at(-1)?.result ?? {}) as Record<string, unknown>;
    // The session's tokens never reach the agent.
    expect(JSON.stringify(result)).not.toMatch(/env-access|env-refresh/);
    return result;
  });

/**
 * The web client the message came from, serving client actions: it approves the gateway's device
 * code with its account, as Settings' switch does, and records each code.
 */
const serveWeb = (
  approved: Deferred.Deferred<string>,
  options: { readonly sessionId?: string; readonly refuse?: string } = {},
) =>
  Effect.gen(function* () {
    const actions = yield* FwaiClientActions.FwaiClientActions;
    const web = { sessionId: AuthSessionId.make(options.sessionId ?? "session-web") };
    const requests = yield* actions.connect(web, { surface: "web" });
    yield* Stream.runForEach(requests, (request) =>
      Effect.gen(function* () {
        if (request.request.action === "info") {
          yield* actions.respond(web, {
            requestId: request.requestId,
            outcome: { type: "ok", result: { action: "info", client: { surface: "web" } } },
          });
          return;
        }
        if (request.request.action !== "gateway_device_code") return;
        yield* Deferred.succeed(approved, request.request.userCode);
        yield* actions.respond(web, {
          requestId: request.requestId,
          outcome:
            options.refuse === undefined
              ? { type: "ok", result: { action: "gateway_device_code", approved: true } }
              : { type: "error", message: options.refuse },
        });
      }).pipe(Effect.orDie),
    ).pipe(Effect.forkScoped);
  });

const settingsNow = Effect.flatMap(ServerSettings.ServerSettingsService, (s) => s.getSettings);

const untilConnected = Effect.flatMap(FwaiGatewayAuth.FwaiGatewayAuth, (auth) =>
  auth.state.pipe(
    Stream.filter((state) => state.status === "connected"),
    Stream.take(1),
    Stream.runDrain,
  ),
);

it.effect("connects by device sign-in, switches routing and the project, and disconnects", () =>
  withGateway({}, (gateway) =>
    Effect.gen(function* () {
      expect(yield* callGateway({ action: "status" })).toEqual({
        connection: { status: "signed-out" },
        routing: { enabled: false, claude: true, codex: true },
        routes: { claude: false, codex: false },
        projectId: null,
      });
      // Routing needs a session; the switches for each provider do not.
      expect(
        yield* callGateway({ action: "set_routing", routing: { enabled: true } }),
      ).toMatchObject({ code: "invalid_request" });
      expect((yield* settingsNow).fwaiGatewayEnabled).toBe(false);
      yield* callGateway({ action: "set_routing", routing: { codex: false } });
      expect((yield* settingsNow).fwaiGatewayCodex).toBe(false);

      // The web client approves the code with its account; the server's own poll then turns
      // routing on, and connect answers once it has.
      const approved = yield* Deferred.make<string>();
      yield* serveWeb(approved);
      const connecting = yield* callGateway({ action: "connect" }).pipe(Effect.forkScoped);
      expect(yield* Deferred.await(approved)).toBe("ABCD-EFGH");
      yield* TestClock.adjust("1 second");
      yield* untilConnected;
      expect(yield* Fiber.join(connecting)).toMatchObject({
        connection: { status: "connected", username: "ada" },
        routing: { enabled: true },
      });
      expect(yield* callGateway({ action: "status" })).toEqual({
        connection: { status: "connected", username: "ada" },
        routing: { enabled: true, claude: true, codex: false },
        routes: { claude: true, codex: false },
        projectId: null,
      });

      expect(
        yield* callGateway({ action: "set_routing", routing: { codex: true, claude: false } }),
      ).toMatchObject({ routes: { claude: false, codex: true } });
      expect(
        yield* callGateway({ action: "set_routing", routing: { enabled: false } }),
      ).toMatchObject({
        connection: { status: "connected" },
        routing: { enabled: false },
        routes: { claude: false, codex: false },
      });
      expect((yield* settingsNow).fwaiGatewayEnabled).toBe(false);
      expect(
        yield* callGateway({ action: "set_routing", routing: { enabled: true, claude: true } }),
      ).toMatchObject({ routes: { claude: true, codex: true } });

      expect(yield* callGateway({ action: "set_project", projectId: "proj-alpha" })).toMatchObject({
        projectId: "proj-alpha",
      });
      expect((yield* settingsNow).fwaiGatewayProjectId).toBe("proj-alpha");
      yield* callGateway({ action: "set_project", projectId: null });
      expect((yield* settingsNow).fwaiGatewayProjectId).toBeNull();
      expect(yield* callGateway({ action: "set_project" })).toMatchObject({
        code: "invalid_request",
      });

      // Already signed in, connect is the routing switch alone: no second sign-in.
      yield* callGateway({ action: "set_routing", routing: { enabled: false } });
      expect(yield* callGateway({ action: "connect" })).toMatchObject({
        connection: { status: "connected" },
        routing: { enabled: true },
      });
      expect(
        gateway.requests.filter((request) => request.path === "/oauth/device/code"),
      ).toHaveLength(1);

      expect(yield* callGateway({ action: "disconnect" })).toEqual({
        connection: { status: "signed-out" },
        routing: { enabled: false, claude: true, codex: true },
        routes: { claude: false, codex: false },
        projectId: null,
      });
      expect(gateway.requests.map((request) => request.path)).toContain("/v1/account/logout");
      // Signed out, routing cannot come back on without a new sign-in.
      expect(
        yield* callGateway({ action: "set_routing", routing: { enabled: true } }),
      ).toMatchObject({ code: "invalid_request" });
    }),
  ),
);

const noSignInStarted = (gateway: ReturnType<typeof fakeGateway>) =>
  Effect.gen(function* () {
    expect(gateway.requests.map((request) => request.path)).not.toContain("/oauth/device/code");
    expect(yield* callGateway({ action: "status" })).toMatchObject({
      connection: { status: "signed-out" },
    });
  });

it.effect("a run no client started cannot connect: no sign-in starts", () =>
  withGateway({ fwaiRun: null }, (gateway) =>
    Effect.gen(function* () {
      expect(yield* callGateway({ action: "connect" })).toMatchObject({
        code: "no_origin_client",
      });
      yield* noSignInStarted(gateway);
    }),
  ),
);

it.effect("a group or colleague's run cannot borrow the owner's app to connect", () =>
  withGateway(
    { fwaiRun: { originClientSessionId: "session-web", actingAccountId: "mallory" } },
    (gateway) =>
      Effect.gen(function* () {
        yield* serveWeb(yield* Deferred.make<string>());
        expect(yield* callGateway({ action: "connect" })).toMatchObject({
          code: "not_owner_run",
        });
        yield* noSignInStarted(gateway);
      }),
  ),
);

it.effect("another of the owner's clients is never asked when the sending one is gone", () =>
  withGateway({}, (gateway) =>
    Effect.gen(function* () {
      const asked = yield* Deferred.make<string>();
      yield* serveWeb(asked, { sessionId: "session-phone" });
      expect(yield* callGateway({ action: "connect" })).toMatchObject({
        code: "client_not_connected",
      });
      expect(yield* Deferred.isDone(asked)).toBe(false);
      yield* noSignInStarted(gateway);
    }),
  ),
);

it.effect("a code the app cannot approve ends the sign-in, so Settings is not left waiting", () =>
  withGateway({}, () =>
    Effect.gen(function* () {
      yield* serveWeb(yield* Deferred.make<string>(), { refuse: "Sign in to fwai first." });
      expect(yield* callGateway({ action: "connect" })).toMatchObject({
        message: expect.stringContaining("Sign in to fwai first."),
      });
      expect(yield* callGateway({ action: "status" })).toMatchObject({
        connection: { status: "signed-out" },
        routing: { enabled: false },
      });
    }),
  ),
);

const PLAN_AND_ORGANIZATION = {
  plan: {
    planLabel: "Pro",
    fiveHourPercent: 12,
    weeklyPercent: 40,
    fiveHourResetsAt: "2026-12-20T15:00:00Z",
    weeklyResetsAt: "2026-12-24T00:00:00Z",
  },
  organization: {
    organizationName: "Acme",
    currentProjectId: "proj-alpha",
    projects: [
      {
        id: "proj-alpha",
        kind: "project" as const,
        name: "Alpha",
        usable: true,
        fiveHourPercent: 5,
        weeklyPercent: 30,
        exhausted: false,
      },
    ],
  },
};
const COLLEAGUES = {
  inOrganization: true,
  members: [
    { userId: "u-1", username: "ada", role: "owner" as const, projectIds: ["proj-alpha"] },
    { userId: "u-2", username: "adam", role: "member" as const, projectIds: [] },
  ],
  nextCursor: "cursor-2",
};

/** The web client the message came from, reading its own account as Settings does. */
const serveAccount = (
  asked: Array<FwaiClientAction>,
  options: { readonly sessionId?: string; readonly fail?: string } = {},
) =>
  Effect.gen(function* () {
    const actions = yield* FwaiClientActions.FwaiClientActions;
    const web = { sessionId: AuthSessionId.make(options.sessionId ?? "session-web") };
    const requests = yield* actions.connect(web, { surface: "web" });
    yield* Stream.runForEach(requests, (request) =>
      Effect.gen(function* () {
        const action = request.request;
        if (action.action !== "gateway_account") return;
        asked.push(action);
        yield* actions.respond(web, {
          requestId: request.requestId,
          outcome:
            options.fail !== undefined
              ? { type: "error", message: options.fail }
              : action.operation === "quota"
                ? {
                    type: "ok",
                    result: { action: "gateway_account", quota: PLAN_AND_ORGANIZATION },
                  }
                : { type: "ok", result: { action: "gateway_account", colleagues: COLLEAGUES } },
        });
      }).pipe(Effect.orDie),
    ).pipe(Effect.forkScoped);
  });

it.effect("reads quota through the app the message came from, with the environment's project", () =>
  withGateway({}, (gateway) =>
    Effect.gen(function* () {
      const asked: Array<FwaiClientAction> = [];
      yield* serveAccount(asked);
      yield* callGateway({ action: "set_project", projectId: "proj-alpha" });
      expect(yield* callGateway({ action: "quota" })).toEqual({
        ...PLAN_AND_ORGANIZATION,
        projectId: "proj-alpha",
      });
      expect(asked).toEqual([
        { action: "gateway_account", operation: "quota", projectId: "proj-alpha" },
      ]);
      // The environment holds no session and asks the gateway nothing itself.
      expect(gateway.requests).toEqual([]);
    }),
  ),
);

it.effect("lists colleagues through the app, filtered and paged as asked", () =>
  withGateway({}, (gateway) =>
    Effect.gen(function* () {
      const asked: Array<FwaiClientAction> = [];
      yield* serveAccount(asked);
      expect(
        yield* callGateway({
          action: "colleagues",
          query: "ad",
          projectId: "proj-alpha",
          limit: 2,
          cursor: "cursor-1",
        }),
      ).toEqual(COLLEAGUES);
      expect(asked).toEqual([
        {
          action: "gateway_account",
          operation: "colleagues",
          query: "ad",
          projectId: "proj-alpha",
          limit: 2,
          cursor: "cursor-1",
        },
      ]);
      expect(gateway.requests).toEqual([]);
    }),
  ),
);

it.effect("passes on the app's failure to read the account", () =>
  withGateway({}, () =>
    Effect.gen(function* () {
      yield* serveAccount([], { fail: "Sign in to fwai in this app first." });
      for (const action of ["quota", "colleagues"]) {
        expect(yield* callGateway({ action })).toMatchObject({
          code: "client_failed",
          message: expect.stringContaining("Sign in to fwai in this app first."),
        });
      }
    }),
  ),
);

it.effect("a run no client started cannot read quota or colleagues, and asks nobody", () =>
  withGateway({ fwaiRun: null }, (gateway) =>
    Effect.gen(function* () {
      const asked: Array<FwaiClientAction> = [];
      yield* serveAccount(asked);
      for (const action of ["quota", "colleagues"]) {
        expect(yield* callGateway({ action })).toMatchObject({ code: "no_origin_client" });
      }
      expect(asked).toEqual([]);
      expect(gateway.requests).toEqual([]);
    }),
  ),
);

it.effect.each([
  ["a colleague's", { originClientSessionId: "session-web", actingAccountId: "mallory" }],
  ["a group chat's", { originClientSessionId: "session-web", originBotDeliveryId: "delivery-1" }],
] as const)("%s run cannot read the owner's quota or colleagues through their app", ([, fwaiRun]) =>
  withGateway({ fwaiRun }, () =>
    Effect.gen(function* () {
      const asked: Array<FwaiClientAction> = [];
      yield* serveAccount(asked);
      for (const action of ["quota", "colleagues"]) {
        expect(yield* callGateway({ action })).toMatchObject({ code: "not_owner_run" });
      }
      expect(asked).toEqual([]);
    }),
  ),
);

it.effect("is fwai_gateway in source and fwai_code_gateway to agents", () =>
  Effect.gen(function* () {
    expect(Object.keys(GatewayToolkit.tools)).toEqual(["fwai_gateway"]);
    const names = (yield* McpServer.McpServer).tools.map(({ tool }) => tool.name);
    expect(names).toContain("fwai_code_gateway");
    expect(names).not.toContain("fwai_gateway");
  }).pipe(Effect.provide(FwaiMcpToolList.layerRegisteredTools)),
);
