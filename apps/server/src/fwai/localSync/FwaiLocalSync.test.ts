import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  EnvironmentId,
  type FwaiLocalSyncedFolder,
  type HostPowerSnapshot,
  type FwaiSyncFlushReport,
  type FwaiSyncFlushRequest,
  FwaiLocalDeviceId,
  type FwaiSyncServeInput,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as HostPowerMonitor from "../../background/HostPowerMonitor.ts";
import * as ServerConfig from "../../config.ts";
import * as FwaiLocalDevice from "../localDevice/FwaiLocalDevice.ts";
import * as FwaiLocalSync from "./FwaiLocalSync.ts";
import type { MutagenEngine } from "./mutagenEngine.ts";
import { SyncManager } from "./syncManager.ts";
import type { SyncRuntimeInput } from "./syncRuntime.ts";

const ALICE = EnvironmentId.make("env-alice");
const BOB = EnvironmentId.make("env-bob");
const DEVICE = FwaiLocalDeviceId.make("0b5f1f0e-9a51-4d6c-8e57-1f3c2a9d7b10");

const engine: MutagenEngine = {
  version: "0.18.1",
  list: async () => [],
  create: async () => undefined,
  pause: async () => undefined,
  resume: async () => undefined,
  terminate: async () => undefined,
  flush: async () => undefined,
  monitor: () => () => undefined,
};

const makeHarness = (env: Record<string, string>) =>
  Effect.gen(function* () {
    const runtime: { input: SyncRuntimeInput | null } = { input: null };
    const woke = yield* Deferred.make<void>();
    let stopped = 0;
    const link = yield* SubscriptionRef.make<FwaiLocalDevice.FwaiCloudLinkHandle | null>(null);
    const account = yield* SubscriptionRef.make<EnvironmentId | null>(null);
    const folders = yield* Queue.unbounded<ReadonlyArray<FwaiLocalSyncedFolder>>();
    const serves = yield* Queue.unbounded<FwaiSyncServeInput>();
    const requests = yield* Queue.unbounded<FwaiSyncFlushRequest>();
    const reports = yield* Queue.unbounded<FwaiSyncFlushReport>();
    const power = yield* Queue.unbounded<HostPowerSnapshot>();

    const client = {
      "fwai.sync.serve": (input: FwaiSyncServeInput) =>
        Stream.unwrap(Queue.offer(serves, input).pipe(Effect.as(Stream.fromQueue(requests)))),
      "fwai.sync.reportFlush": (report: FwaiSyncFlushReport) => Queue.offer(reports, report),
    } as unknown as FwaiLocalDevice.FwaiCloudChannelClient;
    const handle = (environmentId: EnvironmentId): FwaiLocalDevice.FwaiCloudLinkHandle => ({
      environmentId,
      deviceId: DEVICE,
      client,
      syncAgentUrl: Effect.succeed(`wss://${environmentId}.test/api/fwai/sync/agent?wsTicket=t`),
    });

    const layer = FwaiLocalSync.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(
            FwaiLocalDevice.FwaiLocalDevice,
            FwaiLocalDevice.FwaiLocalDevice.of({
              state: Effect.die("unused"),
              changes: Stream.die("unused"),
              setEnabled: () => Effect.die("unused"),
              deviceId: DEVICE,
              links: SubscriptionRef.changes(link),
              accountEnvironment: SubscriptionRef.changes(account),
              setSyncedFolders: (next) => Queue.offer(folders, next).pipe(Effect.asVoid),
              setSyncRescan: () => Effect.void,
              auditList: () => Effect.die("unused"),
            }),
          ),
          Layer.succeed(
            HostPowerMonitor.HostPowerMonitor,
            HostPowerMonitor.HostPowerMonitor.of({
              snapshot: Effect.die("unused"),
              report: () => Effect.void,
              streamChanges: Stream.fromQueue(power),
            }),
          ),
          Layer.succeed(FwaiLocalSync.SyncRuntimeStarter, async (input) => {
            const manager = new SyncManager({
              engine,
              store: { load: () => [], save: () => undefined },
              requestAgentUrl: input.requestAgentUrl,
              dial: () => ({ probe: () => undefined, close: () => undefined }),
              checkLocalFolder: () => true,
              newId: () => "bindingone",
            });
            manager.onBindingsChanged(input.onBindingsChanged);
            const networkChanged = manager.networkChanged.bind(manager);
            manager.networkChanged = () => {
              Deferred.doneUnsafe(woke, Exit.void);
              networkChanged();
            };
            await manager.start();
            runtime.input = input;
            return {
              manager,
              version: "0.18.1",
              daemonPid: undefined,
              stop: async () => {
                stopped++;
                manager.stop();
              },
            };
          }),
          Layer.succeed(HostProcess.Environment, env),
          Layer.succeed(HostProcess.Platform, "darwin"),
          Layer.effect(
            ServerConfig.ServerConfig,
            Effect.map(ServerConfig.ServerConfig, (config) => ({
              ...config,
              mode: "desktop" as const,
            })),
          ).pipe(
            Layer.provide(
              ServerConfig.layerTest(process.cwd(), { prefix: "fwai-local-sync-test-" }),
            ),
          ),
        ),
      ),
      Layer.provideMerge(NodeServices.layer),
    );
    return {
      layer,
      runtime,
      woke,
      link,
      account,
      handle,
      folders,
      serves,
      requests,
      reports,
      power,
      stopped: () => stopped,
    };
  });

const ON = {
  [FwaiLocalSync.FWAI_SYNC_IN_SERVER_ENV]: "1",
  // Any file that exists stands in for the bundled Mutagen; the runtime is fake.
  [FwaiLocalSync.FWAI_MUTAGEN_PATH_ENV]: process.execPath,
};

describe("FwaiLocalSync", () => {
  it.effect("stays off unless the desktop turned it on", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({});
      yield* Effect.gen(function* () {
        const sync = yield* FwaiLocalSync.FwaiLocalSync;
        const snapshot = yield* sync.snapshot;
        assert.isFalse(snapshot.availability.available);
        const refused = yield* sync
          .create({ localPath: "/Users/a/app", environmentId: ALICE, remotePath: "/w/app" })
          .pipe(Effect.flip);
        assert.strictEqual(refused._tag, "FwaiSyncRpcError");
        assert.isNull(harness.runtime.input);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("registers this computer's bindings over the link and answers its flushes", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness(ON);
      yield* Effect.gen(function* () {
        const sync = yield* FwaiLocalSync.FwaiLocalSync;
        // Sync reports its folders once the runtime is up.
        yield* Queue.take(harness.folders);
        yield* SubscriptionRef.set(harness.account, ALICE);
        const view = yield* sync.create({
          localPath: "/Users/a/app",
          environmentId: ALICE,
          remotePath: "/workspace/app",
        });
        yield* SubscriptionRef.set(harness.link, harness.handle(ALICE));

        let served = yield* Queue.take(harness.serves);
        while (served.bindings.length === 0) served = yield* Queue.take(harness.serves);
        assert.strictEqual(served.deviceId, DEVICE);
        assert.deepStrictEqual(
          served.bindings.map((binding) => binding.bindingId),
          [view.binding.id],
        );

        yield* Queue.offer(harness.requests, { requestId: "r1", bindingId: view.binding.id });
        const report = yield* Queue.take(harness.reports);
        assert.strictEqual(report.requestId, "r1");
        // No Mutagen session is connected in this test, so nothing could be flushed.
        assert.isFalse(report.flushed);
        assert.isNull(report.error);

        let reported = yield* Queue.take(harness.folders);
        while (reported.length === 0) reported = yield* Queue.take(harness.folders);
        assert.deepStrictEqual(reported, [
          { bindingId: view.binding.id, remotePath: "/workspace/app", localPath: "/Users/a/app" },
        ]);
      }).pipe(Effect.provide(harness.layer));
      assert.strictEqual(harness.stopped(), 1);
    }),
  );

  it.effect("gives Mutagen a ticket only for the linked account's environment", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness(ON);
      yield* Effect.gen(function* () {
        yield* FwaiLocalSync.FwaiLocalSync;
        yield* Queue.take(harness.folders);
        const input = harness.runtime.input!;
        yield* SubscriptionRef.set(harness.link, harness.handle(ALICE));
        const alice = yield* Effect.promise(() => input.requestAgentUrl(ALICE));
        assert.strictEqual(alice, "wss://env-alice.test/api/fwai/sync/agent?wsTicket=t");
        assert.isNull(yield* Effect.promise(() => input.requestAgentUrl(BOB)));
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("checks the transport again after the computer wakes", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness(ON);
      yield* Effect.gen(function* () {
        yield* FwaiLocalSync.FwaiLocalSync;
        yield* Queue.take(harness.folders);
        const snapshot = (suspended: boolean) => ({ suspended }) as unknown as HostPowerSnapshot;
        yield* Queue.offerAll(harness.power, [snapshot(true), snapshot(false)]);
        yield* Deferred.await(harness.woke);
      }).pipe(Effect.provide(harness.layer));
    }),
  );
});
