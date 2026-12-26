import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  AuthSessionId,
  EnvironmentAuthenticatedAuth,
  EnvironmentAuthenticatedPrincipal,
  EnvironmentHttpApi,
  EnvironmentId,
  EventId,
  ORCHESTRATION_PROTOCOL_HEADER,
  ORCHESTRATION_PROTOCOL_VERSION_TEXT,
  OrchestrationV2AppThread,
  ThreadId,
  ThreadShareId,
  type AuthAccountPrincipal,
  type AuthEnvironmentScope,
} from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as CommandReceiptStore from "../../orchestration-v2/CommandReceiptStore.ts";
import { EventSinkV2 } from "../../orchestration-v2/EventSink.ts";
import * as OrchestrationHttp from "../../orchestration-v2/http.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../../testkit/ProviderReplayHarness.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as OrchestrationEventStore from "../../persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { ProjectEnrichmentService } from "../../project/ProjectEnrichmentService.ts";
import * as ProjectHttp from "../../project/http.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import * as CloudSpeech from "../../speech/CloudSpeech.ts";
import * as LocalSpeechSynthesis from "../../speech/LocalSpeechSynthesis.ts";
import * as MathSpeech from "../../speech/MathSpeech.ts";
import * as OpenRouterSignIn from "../../speech/OpenRouterSignIn.ts";
import * as SpeechSynthesisStreams from "../../speech/synthesisStreams.ts";
import * as SpeechHttp from "../../speech/http.ts";
import * as SpeechService from "../../speech/SpeechService.ts";
import { speechStreamRouteLayer } from "../../speech/stream.ts";
import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as HttpClient from "effect/http/HttpClient";
import {
  AuthAccessWriteScope,
  AuthFilesystemReadScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthPreviewOperateScope,
  AuthSettingsWriteScope,
  AuthTerminalOperateScope,
  FWAI_PLUGIN_UPLOAD_ROUTE_PREFIX,
  SPEECH_STREAM_PATH,
  THREAD_COPY_BUNDLE_ROUTE_PREFIX,
  WS_METHODS,
} from "@t3tools/contracts";
import * as TextGeneration from "../../textGeneration/TextGeneration.ts";
import * as ProjectCloneTracker from "../../project/ProjectCloneTracker.ts";
import { ProjectService } from "../../project/ProjectService.ts";
import { ServerRuntimeStartup } from "../../serverRuntimeStartup.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as ThreadAccessPolicy from "../../threadShare/ThreadAccessPolicy.ts";
import * as ThreadCopyBundleRoute from "../threadCopy/threadCopyBundleRoute.ts";
import * as ThreadCopyBundles from "../threadCopy/ThreadCopyBundles.ts";
import { FwaiPluginService } from "../plugins/FwaiPluginService.ts";
import * as PluginUploadRoute from "../plugins/pluginUploadRoute.ts";

class CollaboratorTestApi extends HttpApi.make("environment")
  .add(EnvironmentHttpApi.groups.orchestration)
  .add(EnvironmentHttpApi.groups.projects)
  .add(EnvironmentHttpApi.groups.voice) {}

const now = DateTime.makeUnsafe("2026-11-30T00:00:00.000Z");
const owner: AuthAccountPrincipal = { accountId: "user-alice", organization: null };
const bob: AuthAccountPrincipal = {
  accountId: "user-bob",
  organization: null,
  shareIds: [ThreadShareId.make("share:bob")],
};

const decodeThread = Schema.decodeUnknownSync(OrchestrationV2AppThread);
const makeThread = (id: string, shares: ReadonlyArray<unknown>) =>
  decodeThread({
    id,
    projectId: "project-1",
    title: id,
    providerInstanceId: "codex",
    modelSelection: { instanceId: "codex", model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { rootThreadId: id, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
    shares,
  });
const sharedThread = makeThread("thread-shared", [
  {
    id: "share:bob",
    target: { kind: "account", id: "user-bob", label: "bob" },
    role: "viewer",
    requireApproval: true,
    status: "active",
    grantedAt: "2026-11-29T00:00:00.000Z",
  },
]);
const privateThread = makeThread("thread-private", []);

// Real stores and the real policy; `principal()` is the session each request arrives with.
const serve = (principal: () => AuthAccountPrincipal | undefined) =>
  Effect.gen(function* () {
    const runtime = ProviderReplayHarness.layerWithRegistry(
      { name: "collaborator-http" },
      ProviderAdapterRegistry.layerFromAdapters([]),
      { runEffectWorker: false },
    );
    const services = yield* Layer.build(
      Layer.mergeAll(
        runtime,
        ThreadManagementService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(runtime, CommandReceiptStore.layer, ServerSettings.layerTest({})),
          ),
        ),
        OrchestrationEventStore.layer,
        ProjectStore.layer,
      ).pipe(Layer.provideMerge(SqlitePersistence.layerMemory)),
    );
    yield* Context.get(services, EventSinkV2).write({
      events: [sharedThread, privateThread].map((thread) => ({
        id: EventId.make(`create-${thread.id}`),
        type: "thread.created" as const,
        threadId: thread.id,
        occurredAt: now,
        payload: thread,
      })),
    });
    const routes = HttpApiBuilder.layer(CollaboratorTestApi).pipe(
      Layer.provide(OrchestrationHttp.layer),
      Layer.provide(ProjectHttp.layer),
      Layer.provide(
        SpeechHttp.speechHttpApiLayer.pipe(
          Layer.provide(Layer.mock(SpeechService.SpeechService)({})),
          Layer.provide(Layer.mock(CloudSpeech.CloudSpeech)({})),
          Layer.provide(Layer.mock(TextGeneration.TextGeneration)({})),
          Layer.provide(Layer.mock(OpenRouterSignIn.OpenRouterSignIn)({})),
          Layer.provide(Layer.mock(MathSpeech.MathSpeech)({})),
          Layer.provide(Layer.mock(ServerEnvironment.ServerEnvironment)({})),
          Layer.provide(Layer.mock(LocalSpeechSynthesis.LocalSpeechSynthesis)({})),
          Layer.provide(Layer.mock(SpeechSynthesisStreams.SpeechSynthesisStreams)({})),
          Layer.provide(ServerSettings.layerTest({})),
        ),
      ),
      Layer.provide(
        ThreadAccessPolicy.layer.pipe(
          Layer.provide(ProjectionStore.layer),
          Layer.provide(Layer.succeedContext(services)),
        ),
      ),
      Layer.provide(
        Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
          getEnvironmentId: Effect.succeed(EnvironmentId.make("env-1")),
        }),
      ),
      Layer.provide(
        Layer.succeed(EnvironmentAuthenticatedAuth, (effect) =>
          Effect.suspend(() => {
            const current = principal();
            return effect.pipe(
              Effect.provideService(EnvironmentAuthenticatedPrincipal, {
                sessionId: AuthSessionId.make("test-session"),
                subject: "cloud-connect",
                method: "bearer-access-token",
                scopes: new Set<AuthEnvironmentScope>([
                  "orchestration:read",
                  "orchestration:operate",
                ]),
                ...(current ? { principal: current } : {}),
              }),
            );
          }),
        ),
      ),
      Layer.provide(Layer.succeedContext(services)),
      Layer.provide(Layer.mock(ProjectEnrichmentService)({})),
      Layer.provide(
        Layer.mock(ProjectService)({
          snapshot: Effect.succeed({ projects: [], updatedAt: "2026-11-30T00:00:00.000Z" }),
        }),
      ),
      Layer.provide(Layer.mock(ServerRuntimeStartup)({})),
      Layer.provide(Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({})),
      Layer.provide(
        Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
      ),
      Layer.provide(HttpPlatform.layer),
      Layer.provide(Etag.layerWeak),
      Layer.provide(NodeServices.layer),
      Layer.provide(NodeCrypto.layer),
    );
    const { handler, dispose } = HttpRouter.toWebHandler(routes, { disableLogger: true });
    yield* Effect.addFinalizer(() => Effect.promise(dispose));
    return (path: string) =>
      Effect.promise(() =>
        handler(
          new Request(`http://localhost${path}`, {
            headers: { [ORCHESTRATION_PROTOCOL_HEADER]: ORCHESTRATION_PROTOCOL_VERSION_TEXT },
          }),
        ),
      );
  });

const threadRoutes = (threadId: ThreadId) => [
  `/api/orchestration/threads/${threadId}`,
  `/api/orchestration/threads/${threadId}/transcript`,
  `/api/orchestration/threads/${threadId}/bounded`,
  `/api/orchestration/threads/${threadId}/history?cursor=x`,
];

const shellThreadIds = (response: Response) =>
  Effect.promise(async () => {
    const body = (await response.json()) as { readonly threads: ReadonlyArray<{ id: string }> };
    return body.threads.map((thread) => thread.id).toSorted();
  });

it.effect("hides unshared threads from a collaborator's HTTP snapshots", () =>
  Effect.gen(function* () {
    const get = yield* serve(() => bob);
    for (const path of threadRoutes(privateThread.id)) {
      const response = yield* get(path);
      expect(response.status, path).toBe(404);
      expect(yield* Effect.promise(() => response.json()), path).toMatchObject({
        reason: "thread_not_found",
      });
    }
    for (const path of threadRoutes(sharedThread.id).slice(0, 3)) {
      expect((yield* get(path)).status, path).toBe(200);
    }
    const shell = yield* get("/api/orchestration/shell");
    expect(shell.status).toBe(200);
    expect(yield* shellThreadIds(shell)).toEqual([sharedThread.id]);
    expect((yield* get("/api/projects")).status).toBe(403);
    expect((yield* get("/api/voice/status")).status).toBe(403);
    // Read aloud runs on the owner's models and cloud keys too.
    expect((yield* get("/api/voice/synthesis/local/models")).status).toBe(403);
  }),
);

it.effect("leaves the owner's HTTP snapshots unfiltered", () =>
  Effect.gen(function* () {
    for (const principal of [owner, undefined]) {
      const get = yield* serve(() => principal);
      for (const path of threadRoutes(privateThread.id).slice(0, 3)) {
        expect((yield* get(path)).status, path).toBe(200);
      }
      expect(yield* shellThreadIds(yield* get("/api/orchestration/shell"))).toEqual(
        [privateThread.id, sharedThread.id].toSorted(),
      );
      expect((yield* get("/api/projects")).status).toBe(200);
      expect((yield* get("/api/voice/status")).status).not.toBe(403);
    }
  }),
);

// The dictation socket only asks for operate scope, which a collaborator session holds.
const voiceSocketStatus = (principal: AuthAccountPrincipal | undefined) =>
  Effect.gen(function* () {
    let upgraded = false;
    const services = yield* Layer.build(
      HttpRouter.serve(
        speechStreamRouteLayer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(EnvironmentAuth.EnvironmentAuth)({
                authenticateWebSocketUpgrade: () =>
                  Effect.succeed({
                    sessionId: AuthSessionId.make("session-voice"),
                    scopes: [AuthOrchestrationOperateScope],
                    ...(principal === undefined ? {} : { principal }),
                  } as never),
              }),
              Layer.mock(SpeechService.SpeechService)({
                startStream: () => Effect.sync(() => (upgraded = true)).pipe(Effect.as(never())),
              }),
            ),
          ),
        ),
        { disableListenLog: true, disableLogger: true },
      ).pipe(Layer.provideMerge(NodeHttpServer.layerTest)),
    );
    // NodeHttpServer.layerTest's client is bound to the test server.
    const response = yield* Context.get(services, HttpClient.HttpClient).get(SPEECH_STREAM_PATH);
    return { status: response.status, upgraded };
  });

function never(): never {
  throw new Error("the stream must not start");
}

it.effect("refuses the dictation socket to a collaborator before it upgrades", () =>
  Effect.gen(function* () {
    expect(yield* voiceSocketStatus(bob)).toEqual({ status: 403, upgraded: false });
    // The owner gets past authorization; a plain GET then fails the WebSocket upgrade.
    expect((yield* voiceSocketStatus(owner)).status).not.toBe(403);
  }),
);

// Routes without a thread check sit behind scopes a share never grants: the preview tunnel needs
// terminal operate, browser uploads preview operate, session revoke access write.
it("grants collaborator sessions only the orchestration scopes", () => {
  expect([...ThreadAccessPolicy.COLLABORATOR_SCOPES].toSorted()).toEqual(
    [AuthOrchestrationReadScope, AuthOrchestrationOperateScope].toSorted(),
  );
  for (const scope of [
    AuthTerminalOperateScope,
    AuthPreviewOperateScope,
    AuthAccessWriteScope,
  ] satisfies ReadonlyArray<AuthEnvironmentScope>) {
    expect(ThreadAccessPolicy.COLLABORATOR_SCOPES).not.toContain(scope);
  }
});

// Thread copies: the bundle download asks for filesystem read and a signed URL bound to the
// session, and a collaborator session is refused before the URL is even read.
const bundleDownload = (principal: AuthAccountPrincipal | undefined) =>
  Effect.gen(function* () {
    let resolved = false;
    const services = yield* Layer.build(
      HttpRouter.serve(
        ThreadCopyBundleRoute.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(EnvironmentAuth.EnvironmentAuth)({
                authenticateWebSocketUpgrade: () =>
                  Effect.succeed({
                    sessionId: AuthSessionId.make("session-copy"),
                    scopes: [
                      AuthOrchestrationReadScope,
                      AuthOrchestrationOperateScope,
                      AuthFilesystemReadScope,
                    ],
                    ...(principal === undefined ? {} : { principal }),
                  } as never),
              }),
              Layer.mock(ThreadCopyBundles.ThreadCopyBundles)({
                take: () => Effect.sync(() => (resolved = true)).pipe(Effect.as(null)),
              }),
            ),
          ),
        ),
        { disableListenLog: true, disableLogger: true },
      ).pipe(Layer.provideMerge(NodeHttpServer.layerTest)),
    );
    const response = yield* Context.get(services, HttpClient.HttpClient).get(
      `${THREAD_COPY_BUNDLE_ROUTE_PREFIX}/payload.signature`,
    );
    return { status: response.status, resolved };
  });

it.effect("refuses a thread copy's bundle download to a collaborator", () =>
  Effect.gen(function* () {
    expect(yield* bundleDownload(bob)).toEqual({ status: 403, resolved: false });
    // The owner gets to the signed URL check; this one names no bundle.
    expect(yield* bundleDownload(owner)).toEqual({ status: 404, resolved: true });
  }),
);

it.effect("keeps a collaborator off both thread copy RPCs, even on a thread shared with them", () =>
  Effect.gen(function* () {
    const policy = yield* ThreadAccessPolicy.ThreadAccessPolicy;
    const calls = [
      [WS_METHODS.threadCopyExport, { threadId: "thread-shared", withCode: true }],
      [WS_METHODS.threadCopyImport, { projectId: "project-1", copyId: "copy-1" }],
    ] as const;
    for (const [method, payload] of calls) {
      expect(Exit.isFailure(yield* Effect.exit(policy.authorizeCall(bob, method, payload)))).toBe(
        true,
      );
      expect(Exit.isSuccess(yield* Effect.exit(policy.authorizeCall(owner, method, payload)))).toBe(
        true,
      );
    }
  }).pipe(
    Effect.provide(
      ThreadAccessPolicy.layer.pipe(
        Layer.provide(
          Layer.mergeAll(ProjectionStore.layer, ProjectStore.layer).pipe(
            Layer.provideMerge(SqlitePersistence.layerMemory),
          ),
        ),
        Layer.provide(NodeCrypto.layer),
      ),
    ),
  ),
);

// Plugin archives: the upload asks for settings write, which a share never grants, and refuses a
// collaborator session before the body is read.
const pluginUpload = (principal: AuthAccountPrincipal | undefined) =>
  Effect.gen(function* () {
    let received = false;
    const services = yield* Layer.build(
      HttpRouter.serve(
        PluginUploadRoute.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(EnvironmentAuth.EnvironmentAuth)({
                authenticateWebSocketUpgrade: () =>
                  Effect.succeed({
                    sessionId: AuthSessionId.make("session-upload"),
                    scopes: [
                      AuthOrchestrationReadScope,
                      AuthOrchestrationOperateScope,
                      AuthSettingsWriteScope,
                    ],
                    ...(principal === undefined ? {} : { principal }),
                  } as never),
              }),
              Layer.mock(FwaiPluginService)({
                receiveUpload: () =>
                  Effect.sync(() => (received = true)).pipe(
                    Effect.as({ ok: false as const, status: 404, detail: "Not Found" }),
                  ),
              }),
            ),
          ),
        ),
        { disableListenLog: true, disableLogger: true },
      ).pipe(Layer.provideMerge(NodeHttpServer.layerTest)),
    );
    const response = yield* Context.get(services, HttpClient.HttpClient).post(
      `${FWAI_PLUGIN_UPLOAD_ROUTE_PREFIX}/7c9e6679-7425-40de-944b-e07fc1f90ae7`,
    );
    return { status: response.status, received };
  });

it.effect("refuses a plugin archive upload to a collaborator before it is read", () =>
  Effect.gen(function* () {
    expect(yield* pluginUpload(bob)).toEqual({ status: 403, received: false });
    expect(yield* pluginUpload(owner)).toEqual({ status: 404, received: true });
    expect(ThreadAccessPolicy.COLLABORATOR_SCOPES).not.toContain(AuthSettingsWriteScope);
  }),
);
