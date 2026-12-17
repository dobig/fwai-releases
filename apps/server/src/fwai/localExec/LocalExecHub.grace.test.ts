// fwai: a computer that resumes its commands across a dropped link: the cloud keeps the
// execution waiting for the link grace and takes its reports from the computer's next link.
import { assert, describe, it } from "@effect/vitest";
import {
  AuthSessionId,
  EnvironmentId,
  FwaiLocalDeviceId,
  type FwaiLocalDeviceInfo,
  type FwaiLocalExecReport,
  type FwaiLocalExecRequest,
  type FwaiLocalExecServerMessage,
  FwaiLocalExecutionId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as LocalExecHub from "./LocalExecHub.ts";

const GRACE_MS = 60_000;
const macId = FwaiLocalDeviceId.make("0f8fad5b-d9cb-469f-a165-70867728950e");
const firstLink = { sessionId: AuthSessionId.make("session-first") };
const secondLink = { sessionId: AuthSessionId.make("session-second") };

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
const id = FwaiLocalExecutionId.make;

const request = (executionId: string): FwaiLocalExecRequest => ({
  executionId: id(executionId),
  threadId: ThreadId.make("thread-main"),
  runId: RunId.make("run-main"),
  command: "make",
  base: { type: "home" },
  timeoutMs: 600_000,
});
const output = (executionId: string, seq: number, data: string): FwaiLocalExecReport => ({
  type: "output",
  executionId: id(executionId),
  seq,
  stream: "stdout",
  data,
});
const finished = (executionId: string): FwaiLocalExecReport => ({
  type: "finished",
  executionId: id(executionId),
  outcome: { type: "exited", exitCode: 0, signal: null },
  durationMs: 3,
});

/** One link of the computer, naming `executions` it still runs; `drop` closes it. */
const link = Effect.fn("link")(function* (
  hub: LocalExecHub.LocalExecHub["Service"],
  caller: { readonly sessionId: AuthSessionId },
  executions: ReadonlyArray<string> = [],
) {
  const scope = yield* Scope.make();
  const messages = yield* hub
    .connect(caller, { device: mac, status, executions: executions.map((name) => id(name)) })
    .pipe(Scope.provide(scope));
  const received = yield* Queue.unbounded<FwaiLocalExecServerMessage>();
  yield* messages.pipe(
    Stream.runForEach((message) => Queue.offer(received, message)),
    Effect.forkScoped,
  );
  return { received, drop: Scope.close(scope, Exit.void) };
});

const setup = Effect.gen(function* () {
  const { hub, channel } = yield* LocalExecHub.makeWith({ graceMs: GRACE_MS });
  const first = yield* link(hub, firstLink);
  const reports = yield* channel
    .execute(macId, request("exec-1"))
    .pipe(Stream.runCollect, Effect.forkChild);
  yield* Queue.take(first.received);
  yield* hub.report(firstLink, output("exec-1", 0, "before "));
  yield* first.drop;
  return { hub, channel, reports };
});

describe("LocalExecHub link grace", () => {
  it.effect("a computer back within the grace carries on with the same execution", () =>
    Effect.gen(function* () {
      const { hub, reports } = yield* setup;
      yield* TestClock.adjust(GRACE_MS - 1_000);
      yield* link(hub, secondLink, ["exec-1"]);
      // The old link's session no longer speaks for it; the new one does.
      yield* hub.report(firstLink, output("exec-1", 1, "stale "));
      yield* hub.report(secondLink, output("exec-1", 1, "after"));
      yield* hub.report(secondLink, finished("exec-1"));
      yield* TestClock.adjust(GRACE_MS);
      const collected = yield* Fiber.join(reports);
      assert.deepStrictEqual(
        collected.map((report) => (report.type === "output" ? report.data : report.type)),
        ["before ", "after", "finished"],
      );
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect("fails the execution as offline once the grace passes without it", () =>
    Effect.gen(function* () {
      const { reports } = yield* setup;
      yield* TestClock.adjust(GRACE_MS);
      const exit = yield* Fiber.await(reports);
      assert.include(String(Exit.isFailure(exit) ? exit.cause : ""), "LocalExecChannelOffline");
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect("a computer back without the execution (it restarted) fails it at once", () =>
    Effect.gen(function* () {
      const { hub, reports } = yield* setup;
      yield* link(hub, secondLink, []);
      const exit = yield* Fiber.await(reports);
      assert.include(String(Exit.isFailure(exit) ? exit.cause : ""), "LocalExecChannelOffline");
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect("a cancel asked while the computer was away goes down its next link", () =>
    Effect.gen(function* () {
      const { hub, channel } = yield* setup;
      yield* channel.cancel(macId, id("exec-1"));
      const second = yield* link(hub, secondLink, ["exec-1"]);
      assert.deepStrictEqual(yield* Queue.take(second.received), {
        type: "cancel",
        executionId: id("exec-1"),
      });
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect("a command sent while the computer is away goes down its next link", () =>
    Effect.gen(function* () {
      const { hub, channel } = yield* setup;
      const reports = yield* channel
        .execute(macId, request("exec-2"))
        .pipe(Stream.runCollect, Effect.forkChild);
      yield* TestClock.adjust(GRACE_MS - 1_000);
      const second = yield* link(hub, secondLink, ["exec-1"]);
      const sent = yield* Queue.take(second.received);
      assert.deepStrictEqual(sent, { type: "execute", request: request("exec-2") });
      yield* hub.report(secondLink, finished("exec-2"));
      const collected = yield* Fiber.join(reports);
      assert.deepStrictEqual(
        collected.map((report) => report.type),
        ["finished"],
      );
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect("a command sent while the computer is away fails once the grace passes", () =>
    Effect.gen(function* () {
      const { channel } = yield* setup;
      const reports = yield* channel
        .execute(macId, request("exec-2"))
        .pipe(Stream.runCollect, Effect.forkChild);
      yield* TestClock.adjust(GRACE_MS);
      const exit = yield* Fiber.await(reports);
      assert.include(String(Exit.isFailure(exit) ? exit.cause : ""), "LocalExecChannelOffline");
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect("stops a command the cloud no longer waits for", () =>
    Effect.gen(function* () {
      const { hub, reports } = yield* setup;
      yield* TestClock.adjust(GRACE_MS);
      yield* Fiber.await(reports);
      const late = yield* link(hub, secondLink, ["exec-1"]);
      assert.deepStrictEqual(yield* Queue.take(late.received), {
        type: "cancel",
        executionId: id("exec-1"),
      });
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );
});
