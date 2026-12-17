// fwai: a new cloud thread's first message names its picked computer at launch, so the first
// turn can run commands on it; no metadata update follows the launch.
import {
  CommandId,
  EnvironmentId,
  FwaiLocalDeviceId,
  MessageId,
  ORCHESTRATION_V2_WS_METHODS,
  ProjectId,
  type OrchestrationV2Command,
  type OrchestrationV2ThreadLaunchInput,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import type * as RpcSession from "../rpc/session.ts";
import { v2Projection, v2ThreadId } from "../state/orchestrationV2TestFixtures.ts";
import { startThreadTurn } from "./commands.ts";
import { setFwaiLocalTarget } from "./fwaiLocalTarget.ts";

const CLOUD = EnvironmentId.make("cloud-env");
const MAC = FwaiLocalDeviceId.make("11111111-1111-4111-8111-111111111111");

const layerTestRandom = Layer.succeed(
  SecureRandom.SecureRandom,
  SecureRandom.make((size) => new Uint8Array(size)),
);

const makeSupervisor = Effect.fn("TestFwaiLocalTarget.makeSupervisor")(function* (
  launches: OrchestrationV2ThreadLaunchInput[],
  commands: OrchestrationV2Command[],
) {
  const client = {
    [ORCHESTRATION_V2_WS_METHODS.dispatchCommand]: (command: OrchestrationV2Command) =>
      Effect.sync(() => {
        commands.push(command);
        return { sequence: commands.length };
      }),
    [ORCHESTRATION_V2_WS_METHODS.launchThread]: (input: OrchestrationV2ThreadLaunchInput) =>
      Effect.sync(() => {
        launches.push(input);
        return { threadId: input.threadId ?? v2ThreadId, projection: v2Projection, resumed: false };
      }),
  } as unknown as WsRpcProtocolClient;
  const session = {
    client,
    initialConfig: Effect.succeed({ environment: { capabilities: {} } } as never),
    subscribeServerConfig: () => Effect.never,
    ready: Effect.void,
    probe: Effect.void,
    inboundFrames: Effect.succeed(0),
    awaitingReply: Effect.succeed(false),
    closed: Effect.never,
  } as unknown as RpcSession.RpcSession;
  return EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: new PrimaryConnectionTarget({
      environmentId: CLOUD,
      label: "Cloud",
      httpBaseUrl: "https://cloud.example.test",
      wsBaseUrl: "wss://cloud.example.test",
    }),
    state: yield* SubscriptionRef.make<SupervisorConnectionState>({
      ...AVAILABLE_CONNECTION_STATE,
      desired: true,
      phase: "connected",
    }),
    session: yield* SubscriptionRef.make(Option.some(session)),
    prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Effect.void,
  } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
});

const launchNewThread = startThreadTurn({
  commandId: CommandId.make("launch-1"),
  threadId: v2ThreadId,
  message: { messageId: MessageId.make("message-1"), role: "user", text: "hi", attachments: [] },
  runtimeMode: "full-access",
  interactionMode: "default",
  bootstrap: {
    createThread: {
      projectId: ProjectId.make("project-1"),
      title: "Thread",
      modelSelection: v2Projection.thread.modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdAt: "2026-06-20T00:00:00.000Z",
    },
  },
});

describe("a new thread's launch", () => {
  it.effect("names the picked computer on its first message and sends nothing else", () =>
    Effect.gen(function* () {
      const launches: OrchestrationV2ThreadLaunchInput[] = [];
      const commands: OrchestrationV2Command[] = [];
      const supervisor = yield* makeSupervisor(launches, commands);
      setFwaiLocalTarget(CLOUD, v2ThreadId, { deviceId: MAC, remembered: null });
      yield* launchNewThread.pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
      );
      setFwaiLocalTarget(CLOUD, v2ThreadId, null);
      yield* launchNewThread.pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
      );
      expect(launches.map((launch) => launch.initialMessage?.localTarget)).toEqual([
        MAC,
        undefined,
      ]);
      expect(launches[1]?.initialMessage).not.toHaveProperty("localTarget");
      expect(commands).toEqual([]);
    }).pipe(Effect.provide(layerTestRandom)),
  );
});
