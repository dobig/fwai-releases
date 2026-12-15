import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { CN_EDGE_TUNNEL_EDGES } from "@t3tools/shared/fwaiCnEdge";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as RelayClient from "@t3tools/shared/relayClient";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ManagedEndpointRuntime from "../cloud/ManagedEndpointRuntime.ts";
import * as RelayClientLedger from "../cloud/RelayClientLedger.ts";
import * as ServerConfig from "../config.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";

const tunnelConfig = {
  providerKind: "cloudflare_tunnel" as const,
  connectorToken: "token",
  tunnelId: "tunnel-1",
};
const registered = "2026-12-14T10:00:00Z INF Registered tunnel connection connIndex=0\n";
const edges = CN_EDGE_TUNNEL_EDGES.join(",");

const makeSpawner = Effect.fnUntraced(function* () {
  const spawned: Array<ChildProcess.StandardCommand> = [];
  const killed: Array<number> = [];
  const outputs: Array<Queue.Queue<Uint8Array>> = [];
  const exits: Array<Deferred.Deferred<ChildProcessSpawner.ExitCode>> = [];
  const started = yield* Queue.unbounded<number>();
  const spawner = ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      if (!ChildProcess.isStandardCommand(command)) return yield* Effect.die("standard command");
      const index = spawned.length;
      spawned.push(command);
      const output = yield* Queue.unbounded<Uint8Array>();
      const exit = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
      outputs[index] = output;
      exits[index] = exit;
      const handle = ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(900 + index),
        exitCode: Deferred.await(exit),
        exitStatus: Effect.map(Deferred.await(exit), (code) => ({ _tag: "Exited", code })),
        isRunning: Effect.succeed(true),
        // Only a kill of a running process counts; scope cleanup kills exited ones again.
        kill: () =>
          Effect.gen(function* () {
            if (yield* Deferred.isDone(exit)) return;
            killed.push(900 + index);
            yield* Deferred.succeed(exit, ChildProcessSpawner.ExitCode(143));
          }),
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: Stream.empty,
        stderr: Stream.empty,
        all: Stream.fromQueue(output),
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      });
      yield* Effect.addFinalizer(() => handle.kill().pipe(Effect.ignore));
      yield* Queue.offer(started, index);
      return handle;
    }),
  );
  const edgeOf = (index: number) => spawned[index]!.options.env?.TUNNEL_EDGE;
  const register = (
    runtime: ManagedEndpointRuntime.CloudManagedEndpointRuntime["Service"],
    index: number,
  ) =>
    Queue.offer(outputs[index]!, new TextEncoder().encode(registered)).pipe(
      Effect.andThen(Stream.runHead(runtime.tunnelConnected)),
    );
  return { spawner, spawned, killed, exits, started, edgeOf, register };
});

const startRuntime = (
  spawner: ReturnType<typeof ChildProcessSpawner.make>,
  env: Record<string, string>,
) =>
  Effect.gen(function* () {
    const context = yield* Layer.build(
      ManagedEndpointRuntime.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            ManagedPolicy.layerTest(),
            Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make(() => Effect.die("unused")),
            ),
            Layer.succeed(
              RelayClient.RelayClient,
              RelayClient.RelayClient.of({
                resolve: Effect.succeed({
                  status: "available",
                  executablePath: "cloudflared",
                  source: "path",
                  version: RelayClient.CLOUDFLARED_VERSION,
                }),
                install: Effect.die("unused"),
                installWithProgress: () => Effect.die("unused"),
                pruneManagedVersions: Effect.void,
              }),
            ),
            ServerSecretStore.layer,
            RelayClientLedger.layerTest,
          ).pipe(
            Layer.provideMerge(
              ServerConfig.layerTest(process.cwd(), { prefix: "t3-cn-edge-tunnel-" }),
            ),
            Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        ),
      ),
    );
    return yield* Effect.service(ManagedEndpointRuntime.CloudManagedEndpointRuntime).pipe(
      Effect.provide(context),
    );
  }).pipe(
    Effect.provideService(HostProcess.Environment, env),
    Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))),
  );

describe("cloudflared through the China edge", () => {
  it.effect("restarts direct when the edge does not register in 30 s, then tries it again", () =>
    Effect.gen(function* () {
      const fixture = yield* makeSpawner();
      const runtime = yield* startRuntime(fixture.spawner, {});
      yield* runtime.applyConfig(tunnelConfig);
      expect(yield* Queue.take(fixture.started)).toBe(0);
      expect(fixture.edgeOf(0)).toBe(edges);
      expect(new Set(CN_EDGE_TUNNEL_EDGES).size).toBe(4);

      yield* TestClock.adjust(Duration.seconds(29));
      expect(fixture.killed).toEqual([]);
      yield* TestClock.adjust(Duration.seconds(1));
      expect(fixture.killed).toEqual([900]);
      expect(yield* Queue.take(fixture.started)).toBe(1);
      expect(fixture.edgeOf(1)).toBeUndefined();

      // A direct connector that registered and later exits restarts through the edge again.
      yield* fixture.register(runtime, 1);
      yield* TestClock.adjust(Duration.seconds(31));
      yield* Deferred.succeed(fixture.exits[1]!, ChildProcessSpawner.ExitCode(1));
      expect(yield* Queue.take(fixture.started)).toBe(2);
      expect(fixture.edgeOf(2)).toBe(edges);

      // Registered through the edge: no restart.
      yield* fixture.register(runtime, 2);
      yield* TestClock.adjust(Duration.minutes(1));
      expect(fixture.killed).toEqual([900]);
    }),
  );

  it.effect("starts direct after an edge connector exits before registering", () =>
    Effect.gen(function* () {
      const fixture = yield* makeSpawner();
      const runtime = yield* startRuntime(fixture.spawner, {});
      yield* runtime.applyConfig(tunnelConfig);
      expect(yield* Queue.take(fixture.started)).toBe(0);
      // cloudflared exits at once when it cannot resolve any edge name.
      yield* Deferred.succeed(fixture.exits[0]!, ChildProcessSpawner.ExitCode(1));
      expect(yield* Queue.take(fixture.started)).toBe(1);
      expect(fixture.edgeOf(1)).toBeUndefined();
    }),
  );

  it.effect("stays direct with T3CODE_FWAI_CN_EDGE=off and keeps a user's TUNNEL_EDGE", () =>
    Effect.gen(function* () {
      for (const [env, expected] of [
        [{ T3CODE_FWAI_CN_EDGE: "off" }, undefined],
        [{ TUNNEL_EDGE: "my-edge.example:7844" }, "my-edge.example:7844"],
      ] as const) {
        const fixture = yield* makeSpawner();
        const runtime = yield* startRuntime(fixture.spawner, env);
        yield* runtime.applyConfig(tunnelConfig);
        expect(yield* Queue.take(fixture.started)).toBe(0);
        expect(fixture.edgeOf(0)).toBe(expected);
        yield* TestClock.adjust(Duration.minutes(1));
        expect(fixture.killed).toEqual([]);
        yield* runtime.applyConfig(null);
      }
    }),
  );
});
