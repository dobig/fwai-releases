// fwai: this computer's end of local execution's channel: runs each request with the
// LocalCommandRunner and reports `started`, batched output, then `finished`; a synced folder is
// re-read before and after. Executions outlive one link: through a drop they run on for the link
// grace, their reports wait, and the next link names them and delivers the rest.
import {
  type EnvironmentId,
  type FwaiLocalDeviceInfo,
  type FwaiLocalExecAuditEntry,
  type FwaiLocalDeviceStatus,
  type FwaiLocalExecOutputStream,
  type FwaiLocalExecReport,
  type FwaiLocalExecRequest,
  type FwaiLocalExecServeInput,
  type FwaiLocalExecServerMessage,
  type FwaiLocalExecutionId,
  type FwaiSyncHold,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import type * as Scope from "effect/Scope";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { holdFailure, rescanFailure } from "../localExec/syncBarrier.ts";
import { LocalCommandRunner } from "./LocalCommandRunner.ts";

const OUTPUT_INTERVAL = Duration.millis(100);
/** The contract's limit for one output report. */
const MAX_CHUNK_CHARS = 262_144;
/** Output kept per execution while the link is away; more is dropped (the cloud caps its log). */
const MAX_BUFFERED_OUTPUT_CHARS = 8 * 1024 * 1024;
/** A report the link refuses this many times while attached is dropped, as it was before. */
const MAX_REPORT_ATTEMPTS = 3;
/** How long a new link waits for the cloud to take its `serve` before delivering what waited. */
const READY_RETRY = Duration.millis(250);
const READY_ATTEMPTS = 80;

type Finished = Extract<FwaiLocalExecReport, { readonly type: "finished" }>;
type Outcome = Finished["outcome"];

/**
 * Re-reads a synced folder now: `baseline` takes it as it is, `judge` runs what went missing past
 * mass-delete protection. Either returns the hold left on the binding.
 */
export type SyncRescan = (
  bindingId: string,
  mode: "judge" | "baseline",
) => Effect.Effect<FwaiSyncHold | null, { readonly message: string }>;

/** The channel's methods on the cloud environment, as the link's RPC client offers them. */
export interface LocalExecLinkClient<E> {
  readonly serve: (input: FwaiLocalExecServeInput) => Stream.Stream<FwaiLocalExecServerMessage, E>;
  readonly report: (report: FwaiLocalExecReport) => Effect.Effect<void, E>;
  readonly updateStatus: (status: FwaiLocalDeviceStatus) => Effect.Effect<void, E>;
}

interface Execution {
  readonly cancel: Deferred.Deferred<void>;
  readonly environmentId: EnvironmentId;
  /** Reports not yet taken by a link, oldest first. */
  readonly outbox: Array<FwaiLocalExecReport>;
  bufferedChars: number;
  attempts: number;
  /** `finished` is in the outbox: the entry goes once it is delivered. */
  done: boolean;
  fiber: Fiber.Fiber<void> | null;
}

interface Attachment {
  /** Sends one report; false when the link refused it. */
  readonly report: (report: FwaiLocalExecReport) => Effect.Effect<boolean>;
  readonly environmentId: EnvironmentId;
  ready: boolean;
}

/** This computer's executions across links (one registry per local server). */
export interface LocalExecutions {
  /**
   * Makes `client` the link reports go over. Executions for another environment are stopped; the
   * rest are returned for the cloud to re-attach. Nothing is delivered until `ready`.
   */
  readonly attach: <E>(
    client: LocalExecLinkClient<E>,
    environmentId: EnvironmentId,
  ) => Effect.Effect<{
    readonly attachment: Attachment;
    readonly executions: ReadonlyArray<FwaiLocalExecutionId>;
  }>;
  /** The cloud has taken the link's `serve`: what waited is delivered, in order. */
  readonly ready: (attachment: Attachment) => Effect.Effect<void>;
  /** The link dropped: executions keep running for the grace, then are stopped. */
  readonly detach: (attachment: Attachment) => Effect.Effect<void>;
  /** Starts `run` once per execution id, outside any one link's scope. */
  readonly start: (
    request: FwaiLocalExecRequest,
    environmentId: EnvironmentId,
    run: (cancel: Deferred.Deferred<void>) => Effect.Effect<void>,
  ) => Effect.Effect<void>;
  readonly cancel: (executionId: FwaiLocalExecutionId) => Effect.Effect<void>;
  /** Queues a report and sends what the link can take now. */
  readonly send: (report: FwaiLocalExecReport) => Effect.Effect<void>;
}

/**
 * The registry. Its runs live in the caller's scope; `graceMs` 0 stops them as soon as their
 * link detaches, as before the grace existed.
 */
export const makeExecutions = Effect.fn("LocalExecAgent.makeExecutions")(function* (options: {
  readonly running: SubscriptionRef.SubscriptionRef<number>;
  readonly graceMs: number;
  readonly maxBufferedOutputChars?: number;
}): Effect.fn.Return<LocalExecutions, never, Scope.Scope> {
  const scope = yield* Effect.scope;
  const maxBuffered = options.maxBufferedOutputChars ?? MAX_BUFFERED_OUTPUT_CHARS;
  const executions = new Map<FwaiLocalExecutionId, Execution>();
  const deliverLock = Semaphore.makeUnsafe(1);
  let current: Attachment | null = null;
  let grace: Fiber.Fiber<void> | null = null;

  const stop = Effect.fn("LocalExecAgent.stopExecutions")(function* (
    keep: (execution: Execution) => boolean,
  ) {
    for (const [executionId, execution] of executions) {
      if (keep(execution)) continue;
      executions.delete(executionId);
      if (execution.fiber !== null) yield* Fiber.interrupt(execution.fiber);
    }
  });

  const deliver = deliverLock.withPermit(
    Effect.gen(function* () {
      const link = current;
      if (link === null || !link.ready) return;
      for (const [executionId, execution] of executions) {
        while (execution.outbox.length > 0) {
          const report = execution.outbox[0]!;
          const sent = yield* link.report(report);
          if (!sent && current === link && ++execution.attempts < MAX_REPORT_ATTEMPTS) return;
          // A link that went away keeps the report for the next one.
          if (!sent && current !== link) return;
          execution.attempts = 0;
          execution.outbox.shift();
          if (report.type === "output") execution.bufferedChars -= report.data.length;
        }
        if (execution.done) executions.delete(executionId);
      }
    }),
  );

  const attach: LocalExecutions["attach"] = Effect.fn("LocalExecAgent.attach")(function* <E>(
    client: LocalExecLinkClient<E>,
    environmentId: EnvironmentId,
  ) {
    if (grace !== null) {
      const pending = grace;
      grace = null;
      yield* Fiber.interrupt(pending);
    }
    yield* stop((execution) => execution.environmentId === environmentId);
    const attachment: Attachment = {
      report: (report) =>
        client.report(report).pipe(
          Effect.as(true),
          Effect.catchCause((cause) =>
            Effect.logWarning("a local execution report could not be sent", { cause }).pipe(
              Effect.as(false),
            ),
          ),
        ),
      environmentId,
      ready: false,
    };
    current = attachment;
    return { attachment, executions: [...executions.keys()] };
  });

  const ready: LocalExecutions["ready"] = (attachment) =>
    Effect.suspend(() => {
      if (current !== attachment) return Effect.void;
      attachment.ready = true;
      return deliver;
    });

  const detach: LocalExecutions["detach"] = Effect.fn("LocalExecAgent.detach")(function* (
    attachment: Attachment,
  ) {
    if (current !== attachment) return;
    current = null;
    if (options.graceMs <= 0) return yield* stop(() => false);
    if (executions.size === 0) return;
    grace = yield* Effect.sleep(Duration.millis(options.graceMs)).pipe(
      Effect.andThen(
        Effect.suspend(() => {
          if (current !== null) return Effect.void;
          grace = null;
          return Effect.logInfo("the cloud link stayed away; stopping local commands", {
            executions: executions.size,
          }).pipe(Effect.andThen(stop(() => false)));
        }),
      ),
      Effect.forkIn(scope),
    );
  });

  const start: LocalExecutions["start"] = Effect.fn("LocalExecAgent.start")(function* (
    request: FwaiLocalExecRequest,
    environmentId: EnvironmentId,
    run: (cancel: Deferred.Deferred<void>) => Effect.Effect<void>,
  ) {
    const { executionId } = request;
    // A request this computer already has (a retried push) runs once.
    if (executions.has(executionId)) return;
    const execution: Execution = {
      cancel: yield* Deferred.make<void>(),
      environmentId,
      outbox: [],
      bufferedChars: 0,
      attempts: 0,
      done: false,
      fiber: null,
    };
    executions.set(executionId, execution);
    yield* SubscriptionRef.update(options.running, (count) => count + 1);
    execution.fiber = yield* run(execution.cancel).pipe(
      Effect.ensuring(
        Effect.suspend(() => {
          execution.fiber = null;
          // Stopped before it finished: nothing more will come for it.
          if (!execution.done && executions.get(executionId) === execution) {
            executions.delete(executionId);
          }
          return SubscriptionRef.update(options.running, (count) => count - 1);
        }),
      ),
      Effect.forkIn(scope),
    );
  });

  const cancel: LocalExecutions["cancel"] = (executionId) =>
    Effect.suspend(() => {
      const execution = executions.get(executionId);
      return execution === undefined
        ? Effect.void
        : Deferred.succeed(execution.cancel, undefined).pipe(Effect.asVoid);
    });

  let warnedFull = false;
  const send: LocalExecutions["send"] = (report) =>
    Effect.suspend(() => {
      const execution = executions.get(report.executionId);
      if (execution === undefined) return Effect.void;
      if (report.type === "output") {
        if (execution.bufferedChars + report.data.length > maxBuffered) {
          if (warnedFull) return Effect.void;
          warnedFull = true;
          return Effect.logWarning("local command output dropped while the cloud link is away", {
            executionId: report.executionId,
          });
        }
        execution.bufferedChars += report.data.length;
      }
      if (report.type === "finished") execution.done = true;
      execution.outbox.push(report);
      return deliver;
    });

  return { attach, ready, detach, start, cancel, send };
});

export interface LocalExecServeOptions<E> {
  readonly client: LocalExecLinkClient<E>;
  /**
   * The registry that keeps executions across links. Without one the link has its own and its
   * commands end with it (and the cloud is not told this computer resumes them).
   */
  readonly executions?: LocalExecutions;
  /** The cloud environment the link reaches. */
  readonly environmentId: EnvironmentId;
  readonly device: FwaiLocalDeviceInfo;
  readonly status: Effect.Effect<FwaiLocalDeviceStatus>;
  /** Later statuses; each one that differs from the last sent goes up. */
  readonly statusChanges: Stream.Stream<FwaiLocalDeviceStatus>;
  /**
   * Whether the link still reaches the signed-in account's own cloud environment. A request
   * arriving after the account changed is refused, even before the link is torn down.
   */
  readonly ownEnvironment: Effect.Effect<boolean>;
  /** Executions running now, for the desktop's notice. */
  readonly running: SubscriptionRef.SubscriptionRef<number>;
  /** Cloud sync's re-read of a synced folder, for commands whose base is one. */
  readonly rescan: SyncRescan;
  readonly outputInterval?: Duration.Input;
  /** Records each request's end in this computer's audit log, refusals included. */
  readonly audit?: (entry: FwaiLocalExecAuditEntry) => Effect.Effect<void>;
}

const failed = (code: Extract<Outcome, { type: "failed" }>["code"], message: string): Outcome => ({
  type: "failed",
  code,
  message,
});

const sameStatus = (left: FwaiLocalDeviceStatus, right: FwaiLocalDeviceStatus) =>
  left.enabled === right.enabled &&
  left.name === right.name &&
  left.syncedFolders.length === right.syncedFolders.length &&
  left.syncedFolders.every((folder, index) => {
    const other = right.syncedFolders[index];
    return (
      other !== undefined &&
      folder.bindingId === other.bindingId &&
      folder.remotePath === other.remotePath &&
      folder.localPath === other.localPath
    );
  });

/** Consecutive pieces of one stream joined, then cut to the contract's size. */
export const coalesceOutput = (
  pieces: ReadonlyArray<{ readonly stream: FwaiLocalExecOutputStream; readonly data: string }>,
) => {
  const joined: Array<{ stream: FwaiLocalExecOutputStream; data: string }> = [];
  for (const piece of pieces) {
    const last = joined.at(-1);
    if (last !== undefined && last.stream === piece.stream) last.data += piece.data;
    else joined.push({ stream: piece.stream, data: piece.data });
  }
  return joined.flatMap(({ stream, data }) => {
    const chunks: Array<{ stream: FwaiLocalExecOutputStream; data: string }> = [];
    let start = 0;
    while (start < data.length) {
      let end = Math.min(start + MAX_CHUNK_CHARS, data.length);
      // Never split a surrogate pair across two reports.
      const code = data.charCodeAt(end - 1);
      if (end < data.length && code >= 0xd800 && code <= 0xdbff) end--;
      chunks.push({ stream, data: data.slice(start, end) });
      start = end;
    }
    return chunks;
  });
};

/**
 * Serves local execution on one link until the cloud ends the stream or it fails; commands still
 * running then are stopped with the link's scope.
 */
export const serve = Effect.fn("LocalExecAgent.serve")(function* <E>(
  options: LocalExecServeOptions<E>,
) {
  const runner = yield* LocalCommandRunner;
  const interval = options.outputInterval ?? OUTPUT_INTERVAL;
  const resumes = options.executions !== undefined;
  const executions =
    options.executions ?? (yield* makeExecutions({ running: options.running, graceMs: 0 }));
  const attached = yield* executions.attach(options.client, options.environmentId);
  yield* Effect.addFinalizer(() => executions.detach(attached.attachment));
  const initial = yield* options.status;
  const lastSent = yield* Ref.make(initial);

  // Read again as the watch starts, so a change between the first read and the watch is sent.
  yield* Stream.concat(Stream.fromEffect(options.status), options.statusChanges).pipe(
    Stream.runForEach((status) =>
      Effect.gen(function* () {
        if (sameStatus(yield* Ref.get(lastSent), status)) return;
        yield* Ref.set(lastSent, status);
        yield* options.client.updateStatus(status);
      }),
    ),
    Effect.catchCause((cause) =>
      Effect.logWarning("this computer's status could not be sent to the cloud", { cause }),
    ),
    Effect.forkScoped,
  );

  const runOne = Effect.fn("LocalExecAgent.runOne")(function* (
    request: FwaiLocalExecRequest,
    cancel: Deferred.Deferred<void>,
  ) {
    const send = executions.send;
    const startedAt = yield* Clock.currentTimeMillis;
    const receivedAt = DateTime.formatIso(yield* DateTime.now);
    let resolvedCwd: string | null = null;
    const audit = (outcome: Outcome, durationMs: number | null) =>
      options.audit === undefined
        ? Effect.void
        : options.audit({
            at: receivedAt,
            executionId: request.executionId,
            environmentId: options.environmentId,
            threadId: request.threadId,
            command: request.command,
            cwd: resolvedCwd ?? request.cwd ?? "",
            exitCode: outcome.type === "exited" ? outcome.exitCode : null,
            failure: outcome.type === "failed" ? outcome.code : null,
            durationMs,
          });
    let seq = 0;
    let buffered: Array<{ stream: FwaiLocalExecOutputStream; data: string }> = [];
    // Uninterruptible: output taken from the buffer is always sent.
    const flush = Effect.suspend(() => {
      const pieces = buffered;
      buffered = [];
      return Effect.forEach(
        coalesceOutput(pieces),
        (chunk) => send({ type: "output", executionId: request.executionId, seq: seq++, ...chunk }),
        { discard: true },
      );
    }).pipe(Effect.uninterruptible);

    const status = yield* options.status;
    const refusal: Outcome | null = !(yield* options.ownEnvironment)
      ? failed(
          "not_owner",
          "Only the signed-in account's own cloud environment runs commands here.",
        )
      : !status.enabled
        ? failed(
            "disabled_on_device",
            "Running commands from cloud environments is turned off on this computer.",
          )
        : null;

    const bindingId = request.base.type === "binding" ? request.base.bindingId : null;
    const before: Outcome | null =
      refusal !== null || bindingId === null
        ? null
        : yield* options.rescan(bindingId, "baseline").pipe(
            Effect.map((hold): Outcome | null =>
              hold === null ? null : { type: "failed", ...holdFailure("before", hold) },
            ),
            Effect.catch((error) =>
              Effect.succeed<Outcome>({
                type: "failed",
                ...rescanFailure("before", error.message),
              }),
            ),
          );

    const outcome: Outcome =
      refusal ??
      before ??
      (yield* Effect.gen(function* () {
        const flusher = yield* flush.pipe(
          Effect.repeat(Schedule.spaced(interval)),
          Effect.forkScoped,
        );
        const result = yield* runner
          .run({
            request,
            environmentId: options.environmentId,
            syncedFolders: status.syncedFolders,
            started: (cwd) =>
              Effect.flatMap(DateTime.now, (now) =>
                Effect.andThen(
                  Effect.sync(() => {
                    resolvedCwd = cwd;
                  }),
                  send({
                    type: "started",
                    executionId: request.executionId,
                    cwd,
                    startedAt: DateTime.formatIso(now),
                  }),
                ),
              ),
            output: (stream, data) =>
              Effect.sync(() => {
                if (data.length > 0) buffered.push({ stream, data });
              }),
          })
          .pipe(
            Effect.map((exit): Outcome => ({ type: "exited", ...exit })),
            Effect.catchTags({
              LocalCommandFailure: (failure) =>
                Effect.succeed<Outcome>({
                  type: "failed",
                  code: failure.code,
                  ...(failure.reason === undefined ? {} : { reason: failure.reason }),
                  message: failure.message,
                }),
            }),
            Effect.raceFirst(
              Deferred.await(cancel).pipe(Effect.as(failed("aborted", "The command was stopped."))),
            ),
            Effect.timeoutOption(request.timeoutMs),
            Effect.map(
              Option.getOrElse(() =>
                failed("timeout", `The command ran past ${request.timeoutMs} ms.`),
              ),
            ),
          );
        yield* Fiber.interrupt(flusher);
        yield* flush;
        return result;
      }).pipe(
        Effect.scoped,
        // The link stayed away past the grace: the command was stopped, and the log says so.
        Effect.onInterrupt(() =>
          audit(failed("aborted", "The connection to the cloud environment closed."), null),
        ),
      ));

    const finishedAt = yield* Clock.currentTimeMillis;
    // Whatever the command did, even cut short, is judged before the cloud flushes it back.
    const afterSync: Finished["afterSync"] =
      bindingId === null || refusal !== null || before !== null
        ? undefined
        : yield* options.rescan(bindingId, "judge").pipe(
            Effect.map((hold) => ({ type: "checked" as const, hold })),
            Effect.catch((error) =>
              Effect.succeed({ type: "failed" as const, message: error.message }),
            ),
          );
    const durationMs = Math.max(0, finishedAt - startedAt);
    yield* audit(outcome, durationMs);
    yield* send({
      type: "finished",
      executionId: request.executionId,
      outcome,
      durationMs,
      ...(afterSync === undefined ? {} : { afterSync }),
    });
  });

  const handle = Effect.fn("LocalExecAgent.handle")(function* (
    message: FwaiLocalExecServerMessage,
  ) {
    if (message.type === "cancel") return yield* executions.cancel(message.executionId);
    yield* executions.start(message.request, options.environmentId, (cancel) =>
      runOne(message.request, cancel),
    );
  });

  if (resumes) {
    // `updateStatus` answers once the cloud holds this link's `serve`; reports sent before that
    // would reach no execution there, so what waited goes after it.
    yield* Effect.suspend(() => options.status).pipe(
      Effect.flatMap(options.client.updateStatus),
      Effect.retry({ schedule: Schedule.spaced(READY_RETRY), times: READY_ATTEMPTS }),
      Effect.ignore,
      Effect.andThen(executions.ready(attached.attachment)),
      Effect.forkScoped,
    );
  } else {
    yield* executions.ready(attached.attachment);
  }

  yield* options.client
    .serve({
      device: options.device,
      status: initial,
      ...(resumes ? { executions: attached.executions } : {}),
    })
    .pipe(Stream.runForEach(handle));
});
