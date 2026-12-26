import { assert, describe, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  type OrchestrationV2ThreadShell,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as EnvironmentKeys from "../cloud/environmentKeys.ts";
import {
  PUBLISH_AGENT_ACTIVITY_SECRET,
  RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
  RELAY_ISSUER_SECRET,
  RELAY_URL_SECRET,
} from "../cloud/config.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { requestThreadId } from "../personalAgent/personalAgentPolicy.ts";
import * as AgentAwarenessRelay from "./AgentAwarenessRelay.ts";

const PROJECT_ID = ProjectId.make("relay-project");
const NOW = "2026-12-24T12:00:00.000Z";

const runningShell = (id: ThreadId): OrchestrationV2ThreadShell => ({
  id,
  projectId: PROJECT_ID,
  title: id,
  providerInstanceId: ProviderInstanceId.make("codex"),
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test-model" },
  runtimeMode: "full-access",
  interactionMode: "default",
  worktreePath: null,
  activeProviderThreadId: null,
  lineage: { rootThreadId: id, parentThreadId: null, relationshipToParent: null },
  forkedFrom: null,
  createdBy: "user",
  creationSource: "web",
  activeRunId: null,
  latestVisibleMessage: null,
  hasActionableProposedPlan: false,
  itemCount: 0,
  visibleItemCount: 0,
  lastVisitedAt: null,
  deletedAt: null,
  branch: null,
  linkedPullRequest: null,
  status: "running",
  activityRunStatus: null,
  pendingRuntimeRequest: null,
  pendingBackgroundTasks: [],
  latestRunId: null,
  latestRunRequestedAt: null,
  latestRunStartedAt: null,
  latestRunCompletedAt: null,
  latestUserMessageAt: null,
  createdAt: DateTime.makeUnsafe(NOW),
  updatedAt: DateTime.makeUnsafe(NOW),
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  snoozedUntil: null,
  snoozedAt: null,
  pinnedAt: null,
});

const makeLinkedRelay = Effect.fnUntraced(function* () {
  const layerPlatform = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
  const configContext = yield* Layer.build(
    ServerConfig.layerTest(process.cwd(), { prefix: "fwai-agent-awareness-relay-test-" }).pipe(
      Layer.provide(NodeServices.layer),
    ),
  );
  const layerConfig = Layer.succeedContext(configContext);
  const secrets = yield* ServerSecretStore.ServerSecretStore.pipe(
    Effect.provide(
      ServerSecretStore.layer.pipe(Layer.provide(layerConfig), Layer.provide(layerPlatform)),
    ),
  );
  const encode = (value: string) => new TextEncoder().encode(value);
  yield* secrets.set(PUBLISH_AGENT_ACTIVITY_SECRET, encode("true"));
  yield* secrets.set(RELAY_URL_SECRET, encode("https://relay.example.test"));
  yield* secrets.set(RELAY_ISSUER_SECRET, encode("https://relay.example.test"));
  yield* secrets.set(RELAY_ENVIRONMENT_CREDENTIAL_SECRET, encode("credential-1"));

  const published: string[] = [];
  const fetch: typeof globalThis.fetch = Object.assign(
    (input: Parameters<typeof globalThis.fetch>[0]) => {
      published.push(String(input));
      return Promise.resolve(Response.json({ ok: true, deliveries: [] }));
    },
    { preconnect: () => {} },
  );
  const threads: AgentAwarenessRelay.AgentAwarenessSource["threads"] = {
    getAgentAwarenessSnapshot: (threadId) =>
      Effect.succeed({ threads: threadId === undefined ? [] : [runningShell(threadId)] }),
    streamDomainEvents: Stream.empty,
  };
  const project = {
    id: PROJECT_ID,
    title: "Project",
    workspaceRoot: "/workspace",
    defaultModelSelection: null,
    scripts: [],
    createdAt: NOW,
    updatedAt: NOW,
    deletedAt: null,
  };
  const projects: AgentAwarenessRelay.AgentAwarenessSource["projects"] = {
    snapshot: Effect.succeed({ projects: [project], updatedAt: NOW }),
    getById: () => Effect.succeedSome(project),
  };
  const relay = yield* AgentAwarenessRelay.makeWithSource({ threads, projects }).pipe(
    Effect.provide(
      Layer.mergeAll(
        EnvironmentKeys.layer,
        ServerEnvironment.layerIdentity,
        FetchHttpClient.layer,
      ).pipe(
        Layer.provideMerge(Layer.succeed(ServerSecretStore.ServerSecretStore, secrets)),
        Layer.provide(layerConfig),
        Layer.provide(layerPlatform),
      ),
    ),
    Effect.provideService(FetchHttpClient.Fetch, fetch),
    Effect.provide(layerPlatform),
  );
  return { relay, published };
});

describe("agent activity for personal agent threads", () => {
  it.effect("publishes nothing for a colleague request thread's own runs", () =>
    Effect.gen(function* () {
      const { relay, published } = yield* makeLinkedRelay();

      yield* relay.publishThread(requestThreadId("areq_1"));
      assert.equal(published.length, 0);

      yield* relay.publishThread(ThreadId.make("personal-agent-work-areq_1"));
      assert.equal(published.length, 1);
    }),
  );
});
