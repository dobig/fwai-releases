// fwai: this computer's end of local execution's channel: what it runs, what it refuses, how it
// batches output, and how it stops a command.
import { assert, describe, it } from "@effect/vitest";
import {
  EnvironmentId,
  FwaiLocalDeviceId,
  type FwaiLocalDeviceInfo,
  type FwaiLocalDeviceStatus,
  type FwaiLocalExecAuditEntry,
  type FwaiLocalExecReport,
  type FwaiLocalExecRequest,
  type FwaiLocalExecServerMessage,
  FwaiLocalExecutionId,
  type FwaiSyncHold,
  FwaiSyncRpcError,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";

import {
  type LocalCommandExecution,
  LocalCommandFailure,
  LocalCommandRunner,
} from "./LocalCommandRunner.ts";
import * as LocalExecAgent from "./localExecAgent.ts";

const mac: FwaiLocalDeviceInfo = {
  deviceId: FwaiLocalDeviceId.make("0f8fad5b-d9cb-469f-a165-70867728950e"),
  name: "Studio Mac",
  platform: "macos",
  osVersion: "15.2",
  arch: "arm64",
  shell: "zsh",
};

const request = (id: string, timeoutMs = 60_000): FwaiLocalExecRequest => ({
  executionId: FwaiLocalExecutionId.make(id),
  threadId: ThreadId.make("thread-main"),
  runId: RunId.make("run-main"),
  command: "ls",
  base: { type: "home" },
  timeoutMs,
});

type Run = (
  execution: LocalCommandExecution,
) => Effect.Effect<
  { readonly exitCode: number; readonly signal: string | null },
  LocalCommandFailure
>;

interface Setup {
  readonly run: Run;
  readonly enabled?: boolean;
  readonly ownEnvironment?: boolean;
  readonly rescan?: LocalExecAgent.SyncRescan;
}

/**
 * Serves with a fake cloud: `push` sends a message down the stream, `reports` and `statuses`
 * collect what the computer sends up, `finished` waits for an execution's last report.
 */
const harness = Effect.fn("harness")(function* (setup: Setup) {
  const down = yield* Queue.unbounded<FwaiLocalExecServerMessage>();
  const reports = yield* Queue.unbounded<FwaiLocalExecReport>();
  const sent: Array<FwaiLocalExecReport> = [];
  const statuses = yield* Queue.unbounded<FwaiLocalDeviceStatus>();
  const serveInputs: Array<unknown> = [];
  const audited: Array<FwaiLocalExecAuditEntry> = [];
  const status = yield* SubscriptionRef.make<FwaiLocalDeviceStatus>({
    enabled: setup.enabled ?? true,
    syncedFolders: [],
  });
  const own = yield* Ref.make(setup.ownEnvironment ?? true);
  const running = yield* SubscriptionRef.make(0);
  const serving = yield* Deferred.make<void>();
  yield* LocalExecAgent.serve({
    client: {
      serve: (input) => {
        serveInputs.push(input);
        return Stream.unwrap(
          Deferred.succeed(serving, undefined).pipe(Effect.as(Stream.fromQueue(down))),
        );
      },
      report: (report) =>
        Effect.sync(() => sent.push(report)).pipe(Effect.andThen(Queue.offer(reports, report))),
      updateStatus: (next) => Queue.offer(statuses, next).pipe(Effect.asVoid),
    },
    environmentId: EnvironmentId.make("env-cloud"),
    device: mac,
    status: SubscriptionRef.get(status),
    statusChanges: SubscriptionRef.changes(status).pipe(Stream.drop(1)),
    ownEnvironment: Ref.get(own),
    running,
    rescan: setup.rescan ?? (() => Effect.succeed(null)),
    audit: (entry) => Effect.sync(() => audited.push(entry)),
  }).pipe(
    Effect.provideService(LocalCommandRunner, LocalCommandRunner.of({ run: setup.run })),
    Effect.forkScoped,
  );
  yield* Deferred.await(serving);
  const finished = Effect.fn("finished")(function* (id: string) {
    for (;;) {
      const report = yield* Queue.take(reports);
      if (report.type === "finished" && report.executionId === id) return report;
    }
  });
  const push = (message: FwaiLocalExecServerMessage) => Queue.offer(down, message);
  return { push, sent, statuses, serveInputs, status, own, running, finished, audited };
});

const exitsWith =
  (exitCode: number): Run =>
  (execution) =>
    execution.started("/Users/me").pipe(Effect.as({ exitCode, signal: null }));

describe("localExecAgent", () => {
  it.effect("registers the computer with its status and runs a request to its exit", () =>
    Effect.gen(function* () {
      const setup = yield* harness({ run: exitsWith(3) });
      yield* setup.push({ type: "execute", request: request("exec-1") });
      const done = yield* setup.finished("exec-1");
      assert.deepStrictEqual(done.type === "finished" && done.outcome, {
        type: "exited",
        exitCode: 3,
        signal: null,
      });
      assert.deepStrictEqual(setup.serveInputs, [
        { device: mac, status: { enabled: true, syncedFolders: [] } },
      ]);
      assert.deepStrictEqual(
        setup.sent.map((report) => report.type),
        ["started", "finished"],
      );
    }),
  );

  it.effect("refuses when the switch is off or the link is not the account's own", () =>
    Effect.gen(function* () {
      let ran = 0;
      const run: Run = (execution) =>
        Effect.sync(() => ran++).pipe(Effect.andThen(exitsWith(0)(execution)));
      const off = yield* harness({ run, enabled: false });
      yield* off.push({ type: "execute", request: request("exec-off") });
      const refused = yield* off.finished("exec-off");
      assert.strictEqual(
        refused.type === "finished" && refused.outcome.type === "failed" && refused.outcome.code,
        "disabled_on_device",
      );
      const foreign = yield* harness({ run, ownEnvironment: false });
      yield* foreign.push({ type: "execute", request: request("exec-foreign") });
      const notOwn = yield* foreign.finished("exec-foreign");
      assert.strictEqual(
        notOwn.type === "finished" && notOwn.outcome.type === "failed" && notOwn.outcome.code,
        "not_owner",
      );
      assert.strictEqual(ran, 0);
    }),
  );

  it.effect(
    "audits every request locally, refusals included, and hands the runner the synced folders",
    () =>
      Effect.gen(function* () {
        const folders: Array<unknown> = [];
        const setup = yield* harness({
          run: (execution) =>
            Effect.sync(() => folders.push(execution.syncedFolders)).pipe(
              Effect.andThen(exitsWith(2)(execution)),
            ),
        });
        const synced = {
          bindingId: "bindingapp01",
          remotePath: "/home/me/app",
          localPath: "/Users/me/app",
        };
        yield* SubscriptionRef.set(setup.status, { enabled: true, syncedFolders: [synced] });
        yield* setup.push({ type: "execute", request: { ...request("exec-ran"), cwd: "src" } });
        yield* setup.finished("exec-ran");
        yield* SubscriptionRef.set(setup.status, { enabled: false, syncedFolders: [] });
        yield* setup.push({ type: "execute", request: { ...request("exec-off"), cwd: "~/x" } });
        yield* setup.finished("exec-off");

        assert.deepStrictEqual(folders, [[synced]]);
        const [ran, off] = setup.audited;
        assert.deepInclude(ran, {
          executionId: FwaiLocalExecutionId.make("exec-ran"),
          environmentId: EnvironmentId.make("env-cloud"),
          threadId: ThreadId.make("thread-main"),
          command: "ls",
          cwd: "/Users/me",
          exitCode: 2,
          failure: null,
        });
        assert.deepInclude(off, { cwd: "~/x", exitCode: null, failure: "disabled_on_device" });
        assert.strictEqual(setup.audited.length, 2);
      }),
  );

  it.effect("passes on the runner's refusal (no executor yet: unsupported_platform)", () =>
    Effect.gen(function* () {
      const setup = yield* harness({
        run: () =>
          Effect.fail(
            new LocalCommandFailure({ code: "unsupported_platform", message: "Not yet." }),
          ),
      });
      yield* setup.push({ type: "execute", request: request("exec-1") });
      const done = yield* setup.finished("exec-1");
      assert.deepStrictEqual(done.type === "finished" && done.outcome, {
        type: "failed",
        code: "unsupported_platform",
        message: "Not yet.",
      });
    }),
  );

  it.effect("batches output about every 100 ms, in order, numbered", () =>
    Effect.gen(function* () {
      const release = yield* Deferred.make<void>();
      const printed = yield* Deferred.make<void>();
      const setup = yield* harness({
        run: (execution) =>
          Effect.gen(function* () {
            yield* execution.started("/Users/me");
            yield* execution.output("stdout", "a");
            yield* execution.output("stdout", "b");
            yield* execution.output("stderr", "!");
            yield* Deferred.succeed(printed, undefined);
            yield* Deferred.await(release);
            yield* execution.output("stdout", "c");
            return { exitCode: 0, signal: null };
          }),
      });
      yield* setup.push({ type: "execute", request: request("exec-1") });
      yield* Deferred.await(printed);
      yield* TestClock.adjust("100 millis");
      yield* Deferred.succeed(release, undefined);
      yield* setup.finished("exec-1");
      const outputs = setup.sent.flatMap((report) =>
        report.type === "output" ? [[report.seq, report.stream, report.data]] : [],
      );
      assert.deepStrictEqual(outputs, [
        [0, "stdout", "ab"],
        [1, "stderr", "!"],
        [2, "stdout", "c"],
      ]);
      assert.strictEqual(setup.sent[0]?.type, "started");
      assert.strictEqual(setup.sent.at(-1)?.type, "finished");
    }),
  );

  it.effect("a cancellation interrupts the command and still reports finished", () =>
    Effect.gen(function* () {
      const killed = yield* Deferred.make<void>();
      const setup = yield* harness({
        run: (execution) =>
          execution.started("/Users/me").pipe(
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() => Deferred.succeed(killed, undefined)),
          ),
      });
      yield* setup.push({ type: "execute", request: request("exec-1") });
      yield* SubscriptionRef.changes(setup.running).pipe(
        Stream.filter((count) => count === 1),
        Stream.runHead,
      );
      yield* setup.push({ type: "cancel", executionId: FwaiLocalExecutionId.make("exec-1") });
      const done = yield* setup.finished("exec-1");
      yield* Deferred.await(killed);
      assert.strictEqual(
        done.type === "finished" && done.outcome.type === "failed" && done.outcome.code,
        "aborted",
      );
      yield* SubscriptionRef.changes(setup.running).pipe(
        Stream.filter((count) => count === 0),
        Stream.runHead,
      );
    }),
  );

  it.effect("stops a command that runs past its timeout", () =>
    Effect.gen(function* () {
      const startedUp = yield* Deferred.make<void>();
      const setup = yield* harness({
        run: (execution) =>
          execution
            .started("/Users/me")
            .pipe(
              Effect.andThen(Deferred.succeed(startedUp, undefined)),
              Effect.andThen(Effect.never),
            ),
      });
      yield* setup.push({ type: "execute", request: request("exec-1", 5_000) });
      yield* Deferred.await(startedUp);
      yield* TestClock.adjust("5 seconds");
      const done = yield* setup.finished("exec-1");
      assert.strictEqual(
        done.type === "finished" && done.outcome.type === "failed" && done.outcome.code,
        "timeout",
      );
    }),
  );

  it.effect("sends status changes up without serving again", () =>
    Effect.gen(function* () {
      const setup = yield* harness({ run: exitsWith(0) });
      yield* SubscriptionRef.set(setup.status, { enabled: false, syncedFolders: [] });
      assert.deepStrictEqual(yield* Queue.take(setup.statuses), {
        enabled: false,
        syncedFolders: [],
      });
      // The switch is read for each request, so the next one is refused at once.
      yield* setup.push({ type: "execute", request: request("exec-1") });
      const refused = yield* setup.finished("exec-1");
      assert.strictEqual(
        refused.type === "finished" && refused.outcome.type === "failed" && refused.outcome.code,
        "disabled_on_device",
      );
      // A status the cloud already has is not sent again.
      yield* SubscriptionRef.set(setup.status, { enabled: false, syncedFolders: [] });
      yield* SubscriptionRef.set(setup.status, { enabled: true, syncedFolders: [] });
      assert.isTrue((yield* Queue.take(setup.statuses)).enabled);
      assert.strictEqual(setup.serveInputs.length, 1);
    }),
  );

  describe("on a synced folder", () => {
    const synced = (id: string): FwaiLocalExecRequest => ({
      ...request(id),
      base: { type: "binding", bindingId: "binding0001", subPath: "app" },
    });
    const recording = (
      steps: Array<string>,
      answers: Partial<
        Record<"baseline" | "judge", Effect.Effect<FwaiSyncHold | null, FwaiSyncRpcError>>
      >,
    ): LocalExecAgent.SyncRescan => {
      return (bindingId, mode) =>
        Effect.sync(() => steps.push(`${mode}:${bindingId}`)).pipe(
          Effect.andThen(answers[mode] ?? Effect.succeed(null)),
        );
    };

    it.effect("re-reads the folder before the command and judges it after", () =>
      Effect.gen(function* () {
        const steps: Array<string> = [];
        const setup = yield* harness({
          run: (execution) =>
            Effect.sync(() => steps.push("run")).pipe(
              Effect.andThen(execution.started("/Users/me/code/app")),
              Effect.as({ exitCode: 0, signal: null }),
            ),
          rescan: recording(steps, {}),
        });
        yield* setup.push({ type: "execute", request: synced("exec-1") });
        const done = yield* setup.finished("exec-1");
        assert.deepStrictEqual(steps, ["baseline:binding0001", "run", "judge:binding0001"]);
        assert.deepStrictEqual(done.type === "finished" && done.afterSync, {
          type: "checked",
          hold: null,
        });
      }),
    );

    it.effect("reports deletions held after the command", () =>
      Effect.gen(function* () {
        const pending = {
          deletions: 900,
          total: 1000,
          sample: ["a.ts"],
          since: "2026-12-14T00:00:00.000Z",
        };
        const setup = yield* harness({
          run: exitsWith(0),
          rescan: recording([], {
            judge: Effect.succeed<FwaiSyncHold>({ reason: "deletions", pending }),
          }),
        });
        yield* setup.push({ type: "execute", request: synced("exec-1") });
        const done = yield* setup.finished("exec-1");
        assert.deepStrictEqual(done.type === "finished" && done.afterSync, {
          type: "checked",
          hold: { reason: "deletions", pending },
        });
      }),
    );

    it.effect("does not run while git holds sync or the folder cannot be read", () =>
      Effect.gen(function* () {
        let ran = 0;
        const run: Run = () =>
          Effect.sync(() => ran++).pipe(Effect.as({ exitCode: 0, signal: null }));
        const git = yield* harness({
          run,
          rescan: recording([], {
            baseline: Effect.succeed<FwaiSyncHold>({ reason: "git-local", repo: "" }),
          }),
        });
        yield* git.push({ type: "execute", request: synced("exec-1") });
        const held = yield* git.finished("exec-1");
        assert.deepStrictEqual(
          held.type === "finished" &&
            held.outcome.type === "failed" && [held.outcome.code, held.outcome.reason],
          ["sync_barrier_failed", "git-local"],
        );
        assert.isUndefined(held.type === "finished" ? held.afterSync : null);
        const broken = yield* harness({
          run,
          rescan: recording([], {
            baseline: Effect.fail(
              new FwaiSyncRpcError({ message: "No sync binding binding0001." }),
            ),
          }),
        });
        yield* broken.push({ type: "execute", request: synced("exec-2") });
        const failed = yield* broken.finished("exec-2");
        assert.deepStrictEqual(
          failed.type === "finished" &&
            failed.outcome.type === "failed" && [failed.outcome.code, failed.outcome.reason],
          ["sync_barrier_failed", "barrier-error"],
        );
        assert.strictEqual(ran, 0);
      }),
    );

    it.effect("leaves an unsynced command's folder alone", () =>
      Effect.gen(function* () {
        const steps: Array<string> = [];
        const setup = yield* harness({ run: exitsWith(0), rescan: recording(steps, {}) });
        yield* setup.push({ type: "execute", request: request("exec-1") });
        const done = yield* setup.finished("exec-1");
        assert.deepStrictEqual(steps, []);
        assert.isUndefined(done.type === "finished" ? done.afterSync : null);
      }),
    );
  });

  it("cuts output into contract-sized chunks without splitting a character", () => {
    const big = `${"x".repeat(262_143)}😀y`;
    const chunks = LocalExecAgent.coalesceOutput([{ stream: "stdout", data: big }]);
    assert.strictEqual(chunks.length, 2);
    assert.strictEqual(chunks[0]?.data.length, 262_143);
    assert.strictEqual(chunks.map((chunk) => chunk.data).join(""), big);
  });
});
