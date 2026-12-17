// fwai: a command outliving its link: it keeps running through a drop, its reports wait and go
// up the next link, which names it to the cloud; past the grace it is stopped.
import { assert, describe, it } from "@effect/vitest";
import {
  EnvironmentId,
  FwaiLocalDeviceId,
  type FwaiLocalDeviceInfo,
  type FwaiLocalDeviceStatus,
  type FwaiLocalExecAuditEntry,
  type FwaiLocalExecReport,
  type FwaiLocalExecRequest,
  type FwaiLocalExecServeInput,
  type FwaiLocalExecServerMessage,
  FwaiLocalExecutionId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";

import { type LocalCommandExecution, LocalCommandRunner } from "./LocalCommandRunner.ts";
import * as LocalExecAgent from "./localExecAgent.ts";

const GRACE_MS = 60_000;
const mac: FwaiLocalDeviceInfo = {
  deviceId: FwaiLocalDeviceId.make("0f8fad5b-d9cb-469f-a165-70867728950e"),
  name: "Studio Mac",
  platform: "macos",
  osVersion: "15.2",
  arch: "arm64",
  shell: "zsh",
};
const status: FwaiLocalDeviceStatus = { enabled: true, syncedFolders: [] };
const environmentId = EnvironmentId.make("env-cloud");
const execId = FwaiLocalExecutionId.make("exec-1");
const request: FwaiLocalExecRequest = {
  executionId: execId,
  threadId: ThreadId.make("thread-main"),
  runId: RunId.make("run-main"),
  command: "make",
  base: { type: "home" },
  timeoutMs: 600_000,
};

/**
 * A command the test drives: `say` prints, `exit` ends it; `killed` resolves if it is stopped.
 */
const controlledCommand = Effect.gen(function* () {
  const lines = yield* Queue.unbounded<string | null>();
  const killed = yield* Deferred.make<void>();
  const run = (execution: LocalCommandExecution) =>
    Effect.gen(function* () {
      yield* execution.started("/Users/me");
      for (;;) {
        const line = yield* Queue.take(lines);
        if (line === null) return { exitCode: 0, signal: null };
        yield* execution.output("stdout", line);
      }
    }).pipe(Effect.onInterrupt(() => Deferred.succeed(killed, undefined)));
  return {
    run,
    killed,
    say: (line: string) => Queue.offer(lines, line),
    exit: Queue.offer(lines, null),
  };
});

const setup = Effect.gen(function* () {
  const command = yield* controlledCommand;
  const running = yield* SubscriptionRef.make(0);
  const audited: Array<FwaiLocalExecAuditEntry> = [];
  const executions = yield* LocalExecAgent.makeExecutions({ running, graceMs: GRACE_MS });
  const runner = LocalCommandRunner.of({ run: command.run });

  /** One link: what the cloud pushes down it, what came up it, and `drop` to close it. */
  const link = Effect.fn("link")(function* (options?: { readonly readyAfterTries?: number }) {
    const scope = yield* Scope.make();
    const down = yield* Queue.unbounded<FwaiLocalExecServerMessage>();
    const sent: Array<FwaiLocalExecReport> = [];
    const serveInputs: Array<FwaiLocalExecServeInput> = [];
    const tries = yield* Ref.make(0);
    const serving = yield* Deferred.make<void>();
    yield* LocalExecAgent.serve({
      client: {
        serve: (input) => {
          serveInputs.push(input);
          return Stream.unwrap(
            Deferred.succeed(serving, undefined).pipe(Effect.as(Stream.fromQueue(down))),
          );
        },
        report: (report) => Effect.sync(() => sent.push(report)),
        // The cloud takes the `serve` only after a few tries here.
        updateStatus: () =>
          Ref.updateAndGet(tries, (count) => count + 1).pipe(
            Effect.flatMap((count) =>
              count > (options?.readyAfterTries ?? 0) ? Effect.void : Effect.fail("not yet"),
            ),
          ),
      },
      executions,
      environmentId,
      device: mac,
      status: Effect.succeed(status),
      statusChanges: Stream.empty,
      ownEnvironment: Effect.succeed(true),
      running,
      rescan: () => Effect.succeed(null),
      audit: (entry) => Effect.sync(() => audited.push(entry)),
      outputInterval: "10 millis",
    }).pipe(
      Effect.provideService(LocalCommandRunner, runner),
      Scope.provide(scope),
      Effect.forkIn(scope),
    );
    yield* Deferred.await(serving);
    return {
      push: (message: FwaiLocalExecServerMessage) => Queue.offer(down, message),
      sent,
      serveInputs,
      drop: Scope.close(scope, Exit.void),
    };
  });
  return { command, running, audited, link };
});

const outputs = (sent: ReadonlyArray<FwaiLocalExecReport>) =>
  sent.flatMap((report) => (report.type === "output" ? [report.data] : []));

describe("localExecAgent link grace", () => {
  it.effect("keeps a command running through a drop and delivers what it printed meanwhile", () =>
    Effect.gen(function* () {
      const { command, link, running } = yield* setup;
      const first = yield* link();
      assert.deepStrictEqual(first.serveInputs[0]?.executions, []);
      yield* first.push({ type: "execute", request });
      yield* command.say("one ");
      yield* TestClock.adjust("10 millis");
      assert.deepStrictEqual(outputs(first.sent), ["one "]);

      yield* first.drop;
      yield* command.say("two ");
      yield* TestClock.adjust(GRACE_MS / 2);
      yield* command.say("three");
      yield* command.exit;
      yield* TestClock.adjust("10 millis");
      assert.strictEqual(yield* SubscriptionRef.get(running), 0);

      // Back within the grace: the new link names the execution, then gets what waited.
      const second = yield* link({ readyAfterTries: 2 });
      assert.deepStrictEqual(second.serveInputs[0]?.executions, [execId]);
      yield* TestClock.adjust("1 second");
      assert.deepStrictEqual(outputs(second.sent), ["two ", "three"]);
      // Numbered on from the first link's, so the cloud drops nothing as a repeat.
      assert.deepStrictEqual(
        second.sent.flatMap((report) => (report.type === "output" ? [report.seq] : [])),
        [1, 2],
      );
      assert.strictEqual(second.sent.at(-1)?.type, "finished");
      yield* TestClock.adjust(GRACE_MS);
      assert.isFalse(yield* Deferred.isDone(command.killed));

      // Delivered: a later link no longer names it.
      yield* second.drop;
      const third = yield* link();
      assert.deepStrictEqual(third.serveInputs[0]?.executions, []);
    }),
  );

  it.effect("stops the command once the link stays away past the grace", () =>
    Effect.gen(function* () {
      const { command, link, running, audited } = yield* setup;
      const first = yield* link();
      yield* first.push({ type: "execute", request });
      yield* command.say("one");
      yield* TestClock.adjust("10 millis");
      yield* first.drop;

      yield* TestClock.adjust(GRACE_MS - 1);
      assert.isFalse(yield* Deferred.isDone(command.killed));
      yield* TestClock.adjust(1);
      yield* Deferred.await(command.killed);
      assert.strictEqual(yield* SubscriptionRef.get(running), 0);
      assert.strictEqual(audited.at(-1)?.failure, "aborted");

      const late = yield* link();
      assert.deepStrictEqual(late.serveInputs[0]?.executions, []);
      yield* TestClock.adjust("1 second");
      assert.deepStrictEqual(late.sent, []);
    }),
  );

  it.effect("a cancel on the next link stops a command that ran on through the drop", () =>
    Effect.gen(function* () {
      const { command, link } = yield* setup;
      const first = yield* link();
      yield* first.push({ type: "execute", request });
      yield* TestClock.adjust("10 millis");
      yield* first.drop;
      const second = yield* link();
      yield* second.push({ type: "cancel", executionId: execId });
      yield* Deferred.await(command.killed);
      yield* TestClock.adjust("1 second");
      const done = second.sent.at(-1);
      assert.strictEqual(
        done?.type === "finished" && done.outcome.type === "failed" && done.outcome.code,
        "aborted",
      );
    }),
  );
});
