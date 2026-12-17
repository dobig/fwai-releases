// fwai: the cloud end of local execution's channel: who may serve, how requests and reports flow,
// what a dropped computer does to its commands, and the computers the cloud remembers.
import { assert, describe, it } from "@effect/vitest";
import {
  AuthSessionId,
  EnvironmentId,
  FwaiLocalDeviceId,
  type FwaiLocalDeviceInfo,
  type FwaiLocalDevicesSnapshot,
  type FwaiLocalExecReport,
  type FwaiLocalExecRequest,
  type FwaiLocalExecServerMessage,
  FwaiLocalExecutionId,
  RunId,
  ThreadId,
  ThreadShareId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as LocalExecHub from "./LocalExecHub.ts";

const macId = FwaiLocalDeviceId.make("0f8fad5b-d9cb-469f-a165-70867728950e");
const desktop = { sessionId: AuthSessionId.make("session-desktop") };
const other = { sessionId: AuthSessionId.make("session-other") };
const collaborator = {
  sessionId: AuthSessionId.make("session-bob"),
  principal: {
    accountId: "user-bob",
    organization: null,
    shareIds: [ThreadShareId.make("share:account:user-bob")],
  },
};

const mac: FwaiLocalDeviceInfo = {
  deviceId: macId,
  name: "Studio Mac",
  environmentId: EnvironmentId.make("mac-local-env"),
  platform: "macos",
  osVersion: "15.2",
  arch: "arm64",
  shell: "zsh",
  appVersion: "1.0.17",
};
const status = { enabled: true, syncedFolders: [] };

const request = (id: string): FwaiLocalExecRequest => ({
  executionId: FwaiLocalExecutionId.make(id),
  threadId: ThreadId.make("thread-main"),
  runId: RunId.make("run-main"),
  command: "ls",
  base: { type: "home" },
  timeoutMs: 60_000,
});

const output = (id: string, seq: number, data: string): FwaiLocalExecReport => ({
  type: "output",
  executionId: FwaiLocalExecutionId.make(id),
  seq,
  stream: "stdout",
  data,
});
const finished = (id: string): FwaiLocalExecReport => ({
  type: "finished",
  executionId: FwaiLocalExecutionId.make(id),
  outcome: { type: "exited", exitCode: 0, signal: null },
  durationMs: 3,
});

/** Serves `mac` in a scope the test closes to drop it; its messages land in a queue. */
const serveMac = Effect.fn("serveMac")(function* (
  hub: LocalExecHub.LocalExecHub["Service"],
  caller = desktop,
) {
  const scope = yield* Scope.make();
  const messages = yield* hub.connect(caller, { device: mac, status }).pipe(Scope.provide(scope));
  const received = yield* Queue.unbounded<FwaiLocalExecServerMessage>();
  yield* messages.pipe(
    Stream.runForEach((message) => Queue.offer(received, message)),
    Effect.forkScoped,
  );
  return { received, drop: Scope.close(scope, Exit.void) };
});

/** Snapshots of the device list as they change, from a subscription opened now. */
const followDevices = Effect.fn("followDevices")(function* (
  hub: LocalExecHub.LocalExecHub["Service"],
) {
  const snapshots = yield* Queue.unbounded<FwaiLocalDevicesSnapshot>();
  yield* hub.devicesChanges.pipe(
    Stream.runForEach((snapshot) => Queue.offer(snapshots, snapshot)),
    Effect.forkScoped,
  );
  return Effect.fn("nextDevices")(function* (
    when: (snapshot: FwaiLocalDevicesSnapshot) => boolean,
  ) {
    for (;;) {
      const snapshot = yield* Queue.take(snapshots);
      if (when(snapshot)) return snapshot;
    }
  });
});

describe("LocalExecHub", () => {
  it.effect("refuses a collaborator's session as a computer", () =>
    Effect.gen(function* () {
      const { hub, channel } = yield* LocalExecHub.make;
      const refused = yield* Effect.flip(
        Effect.scoped(hub.connect(collaborator, { device: mac, status })),
      );
      assert.strictEqual(refused.code, "not_owner");
      assert.isTrue(Option.isNone(yield* channel.device(macId)));
      assert.deepStrictEqual((yield* hub.devices).devices, []);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect("sends a request down the computer's stream and returns its reports in order", () =>
    Effect.gen(function* () {
      const { hub, channel } = yield* LocalExecHub.make;
      const served = yield* serveMac(hub);
      assert.strictEqual(Option.getOrThrow(yield* channel.device(macId)).info.name, "Studio Mac");
      const reports = yield* channel
        .execute(macId, request("exec-1"))
        .pipe(Stream.runCollect, Effect.forkChild);
      const sent = yield* Queue.take(served.received);
      assert.deepStrictEqual(sent, { type: "execute", request: request("exec-1") });
      // Another session cannot speak for the computer, and a repeated chunk is dropped.
      yield* hub.report(other, output("exec-1", 0, "spoofed"));
      yield* hub.report(desktop, output("exec-1", 0, "one"));
      yield* hub.report(desktop, output("exec-1", 0, "one"));
      yield* hub.report(desktop, output("exec-1", 1, "two"));
      yield* hub.report(desktop, finished("exec-1"));
      // After `finished` nothing more is taken.
      yield* hub.report(desktop, output("exec-1", 2, "late"));
      const collected = yield* Fiber.join(reports);
      assert.deepStrictEqual(collected, [
        output("exec-1", 0, "one"),
        output("exec-1", 1, "two"),
        finished("exec-1"),
      ]);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect("pushes a cancellation to the computer running the execution", () =>
    Effect.gen(function* () {
      const { hub, channel } = yield* LocalExecHub.make;
      const served = yield* serveMac(hub);
      yield* channel.execute(macId, request("exec-1")).pipe(Stream.runDrain, Effect.forkChild);
      yield* Queue.take(served.received);
      yield* channel.cancel(macId, FwaiLocalExecutionId.make("exec-1"));
      assert.deepStrictEqual(yield* Queue.take(served.received), {
        type: "cancel",
        executionId: FwaiLocalExecutionId.make("exec-1"),
      });
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect("fails a dropped computer's running execution as offline, and new ones at once", () =>
    Effect.gen(function* () {
      const { hub, channel } = yield* LocalExecHub.make;
      const served = yield* serveMac(hub);
      const running = yield* channel
        .execute(macId, request("exec-1"))
        .pipe(Stream.runCollect, Effect.forkChild);
      yield* Queue.take(served.received);
      yield* hub.report(desktop, output("exec-1", 0, "half"));
      yield* served.drop;
      const exit = yield* Fiber.await(running);
      assert.isTrue(Exit.isFailure(exit));
      assert.include(String(Exit.isFailure(exit) ? exit.cause : ""), "LocalExecChannelOffline");
      assert.isTrue(Option.isNone(yield* channel.device(macId)));
      const offline = yield* Effect.flip(
        channel.execute(macId, request("exec-2")).pipe(Stream.runDrain),
      );
      assert.strictEqual(offline._tag, "LocalExecChannelOffline");
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect("the same computer connecting again replaces its old link", () =>
    Effect.gen(function* () {
      const { hub, channel } = yield* LocalExecHub.make;
      const first = yield* serveMac(hub);
      const running = yield* channel
        .execute(macId, request("exec-1"))
        .pipe(Stream.runDrain, Effect.forkChild);
      yield* Queue.take(first.received);
      const again = yield* serveMac(hub, other);
      assert.isTrue(Exit.isFailure(yield* Fiber.await(running)));
      // The new link carries the next request; the old one is gone.
      yield* channel.execute(macId, request("exec-2")).pipe(Stream.runDrain, Effect.forkChild);
      assert.strictEqual(
        ((yield* Queue.take(again.received)) as { request: FwaiLocalExecRequest }).request
          .executionId,
        "exec-2",
      );
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect("updates a computer's status without ending its stream", () =>
    Effect.gen(function* () {
      const { hub, channel } = yield* LocalExecHub.make;
      const served = yield* serveMac(hub);
      const nextDevices = yield* followDevices(hub);
      yield* hub.updateStatus(desktop, { enabled: false, syncedFolders: [] });
      const snapshot = yield* nextDevices((next) => next.devices[0]?.status.enabled === false);
      assert.isTrue(snapshot.devices[0]?.online);
      assert.isFalse(Option.getOrThrow(yield* channel.device(macId)).status.enabled);
      // The stream still carries requests.
      yield* channel.execute(macId, request("exec-1")).pipe(Stream.runDrain, Effect.forkChild);
      assert.strictEqual((yield* Queue.take(served.received)).type, "execute");
      const unknown = yield* Effect.flip(hub.updateStatus(other, status));
      assert.strictEqual(unknown.code, "not_found");
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect("renames a computer from its status, online and after it goes offline", () =>
    Effect.gen(function* () {
      const { hub, channel } = yield* LocalExecHub.make;
      const served = yield* serveMac(hub);
      const nextDevices = yield* followDevices(hub);
      yield* hub.updateStatus(desktop, { ...status, name: "Desk" });
      yield* nextDevices((next) => next.devices[0]?.name === "Desk");
      assert.strictEqual(Option.getOrThrow(yield* channel.device(macId)).info.name, "Desk");
      yield* served.drop;
      const [offline] = (yield* hub.devices).devices;
      assert.strictEqual(offline?.name, "Desk");
      assert.strictEqual(offline?.environmentId, "mac-local-env");
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect("remembers a computer after it goes offline and after the cloud restarts", () =>
    Effect.gen(function* () {
      const { hub } = yield* LocalExecHub.make;
      const served = yield* serveMac(hub);
      const online = (yield* hub.devices).devices;
      assert.strictEqual(online.length, 1);
      assert.isTrue(online[0]?.online);
      yield* served.drop;
      const [offline] = (yield* hub.devices).devices;
      assert.isFalse(offline?.online);
      assert.strictEqual(offline?.name, "Studio Mac");
      assert.strictEqual(offline?.shell, "zsh");
      assert.strictEqual(offline?.appVersion, "1.0.17");
      // A new service over the same database: no one online, the computer still known.
      const restarted = yield* LocalExecHub.make;
      const [known] = (yield* restarted.hub.devices).devices;
      assert.strictEqual(known?.deviceId, macId);
      assert.isFalse(known?.online);
      assert.strictEqual(known?.firstSeenAt, offline?.firstSeenAt);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );
});
