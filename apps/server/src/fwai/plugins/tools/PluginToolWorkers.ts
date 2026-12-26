// fwai: the worker threads plugin tools run in, and how many may run. One Worker, engine runtime and
// context per call or inspection, ended with `terminate()` on every exit; 2 per plugin and 4 in all
// at once and 60 a minute per plugin, past which a call is refused, never queued.
import * as NodeWorkerThreads from "node:worker_threads";

import type { FwaiPluginError } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";

import { pluginError } from "../pluginStore.ts";
import {
  type ToolHostReply,
  type ToolHostRequest,
  type ToolWorkerData,
  type ToolWorkerLimits,
  ToolWorkerMessage,
} from "./toolProtocol.ts";
import { toolWorkerSource } from "./toolWorkerSource.generated.ts";

const TOOL_LIMITS: ToolWorkerLimits = {
  turnMs: 2_000,
  totalMs: 5_000,
  memoryBytes: 32 * 1024 * 1024,
  // 512 KiB lets V8's own stack run out first on a deep JSON.parse and crashes the engine.
  stackBytes: 128 * 1024,
  hostCalls: 100,
  fetches: 10,
  inFlight: 4,
  messageBytes: 300 * 1024,
  resultBytes: 32 * 1024,
  logLines: 20,
  logChars: 500,
};
const INSPECT_LIMITS: ToolWorkerLimits = { ...TOOL_LIMITS, turnMs: 500, totalMs: 500 };
const TOOL_WALL_LIMIT = Duration.seconds(30);
const INSPECT_WALL_LIMIT = Duration.seconds(2);
const MAX_PER_PLUGIN = 2;
const MAX_TOTAL = 4;
const MAX_PER_MINUTE = 60;
const MAX_FAILURE_CHARS = 4096;
// The parent reads a message's length before it parses it: the request plus its envelope.
const ENVELOPE_BYTES = 1024;

export type ToolOutcome =
  | { readonly _tag: "done"; readonly result: unknown }
  | { readonly _tag: "failed"; readonly message: string };

export interface ToolHost {
  readonly handle: (request: ToolHostRequest) => Effect.Effect<unknown, FwaiPluginError>;
  readonly log: (text: string) => Effect.Effect<void>;
}

export interface RunOptions {
  readonly source: string;
  readonly tool: string;
  readonly argumentsJson: string;
  readonly host: ToolHost;
  readonly limits?: ToolWorkerLimits;
  readonly wallLimit?: Duration.Input;
}

export class PluginToolWorkers extends Context.Service<
  PluginToolWorkers,
  {
    /** Loads `tools.js` with no host functions and checks every declared tool is an exported function. */
    readonly inspect: (
      pluginId: string,
      source: string,
      toolNames: ReadonlyArray<string>,
    ) => Effect.Effect<void, FwaiPluginError>;
    readonly run: (
      pluginId: string,
      options: RunOptions,
    ) => Effect.Effect<ToolOutcome, FwaiPluginError>;
    /** Workers running now, for tests and diagnostics. */
    readonly running: Effect.Effect<number>;
  }
>()("t3/fwai/plugins/tools/PluginToolWorkers") {}

const decodeMessage = Schema.decodeUnknownOption(Schema.fromJsonString(ToolWorkerMessage));
const decodeResult = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const encodeReply = Schema.encodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

const cut = (message: string) =>
  message.length > MAX_FAILURE_CHARS ? `${message.slice(0, MAX_FAILURE_CHARS)}…` : message;

type WorkerEvent =
  | { readonly _tag: "message"; readonly raw: unknown }
  | { readonly _tag: "stopped"; readonly detail: string };

const failedWith = (message: string): ToolOutcome => ({ _tag: "failed", message });

/** One worker, from start to `terminate()`; every message checked before it is parsed. */
const runWorker = (
  data: ToolWorkerData,
  host: ToolHost | null,
  wallLimit: Duration.Input,
): Effect.Effect<ToolOutcome> =>
  Effect.scoped(
    Effect.gen(function* () {
      const events = yield* Queue.unbounded<WorkerEvent>();
      const worker = yield* Effect.acquireRelease(
        Effect.sync(() => {
          const created = new NodeWorkerThreads.Worker(toolWorkerSource, {
            eval: true,
            env: {},
            argv: [],
            execArgv: [],
            stdin: false,
            stdout: true,
            stderr: true,
            workerData: data,
            resourceLimits: { maxOldGenerationSizeMb: 96, maxYoungGenerationSizeMb: 32 },
          });
          // Not shared with the server's own output; nothing reads what the engine might print.
          created.stdout.resume();
          created.stderr.resume();
          created.on("message", (raw: unknown) =>
            Queue.offerUnsafe(events, { _tag: "message", raw }),
          );
          created.on("error", (cause: Error) =>
            Queue.offerUnsafe(events, { _tag: "stopped", detail: cause.message }),
          );
          created.on("exit", (code: number) =>
            Queue.offerUnsafe(events, { _tag: "stopped", detail: `exit ${code}` }),
          );
          return created;
        }),
        (created) => Effect.promise(() => created.terminate()).pipe(Effect.ignore),
      );
      const limits = data.limits;
      const reply = (message: ToolHostReply) =>
        Effect.sync(() => {
          const text = Option.getOrElse(
            encodeReply(message),
            () => `{"id":${message.id},"ok":false,"code":"unsupported","message":"No answer."}`,
          );
          // A worker port, not a window: there is no origin to name.
          // oxlint-disable-next-line unicorn/require-post-message-target-origin
          worker.postMessage(text);
        });
      let calls = 0;
      let fetches = 0;
      let inFlight = 0;
      let logs = 0;
      const breach = (what: string) =>
        failedWith(`The tool broke a limit: ${what}. It was stopped.`);

      for (;;) {
        const event = yield* Queue.take(events);
        if (event._tag === "stopped") {
          yield* Effect.logWarning("plugin tool worker stopped", { detail: event.detail });
          return failedWith("The tool's engine stopped.");
        }
        if (typeof event.raw !== "string") return breach("a message that is not text");
        if (Buffer.byteLength(event.raw, "utf8") > limits.messageBytes + ENVELOPE_BYTES) {
          return breach(`a message over ${limits.messageBytes} bytes`);
        }
        const decoded = decodeMessage(event.raw);
        if (Option.isNone(decoded)) return breach("a message the server does not know");
        const message = decoded.value;
        switch (message._tag) {
          case "done": {
            if (Buffer.byteLength(message.resultJson, "utf8") > limits.resultBytes) {
              return failedWith(`A tool's result is at most ${limits.resultBytes} bytes.`);
            }
            const result = decodeResult(message.resultJson);
            if (Option.isNone(result)) return failedWith("The tool's result is not JSON.");
            return { _tag: "done", result: result.value } satisfies ToolOutcome;
          }
          case "failed":
            return failedWith(cut(message.message));
          case "log":
            logs += 1;
            if (logs <= limits.logLines && host !== null) {
              yield* host.log(message.text.slice(0, limits.logChars));
            }
            break;
          case "host": {
            if (host === null) return breach("a host call while it was inspected");
            calls += 1;
            if (message.request._tag === "fetch") fetches += 1;
            inFlight += 1;
            if (calls > limits.hostCalls) return breach(`more than ${limits.hostCalls} host calls`);
            if (fetches > limits.fetches) return breach(`more than ${limits.fetches} fetches`);
            if (inFlight > limits.inFlight) {
              return breach(`more than ${limits.inFlight} calls at once`);
            }
            const id = message.id;
            yield* host.handle(message.request).pipe(
              Effect.match({
                onSuccess: (value): ToolHostReply => ({ id, ok: true, value: value ?? null }),
                onFailure: (error): ToolHostReply => ({
                  id,
                  ok: false,
                  code: error.code,
                  message: error.message,
                }),
              }),
              Effect.flatMap(reply),
              Effect.ensuring(Effect.sync(() => (inFlight -= 1))),
              Effect.forkScoped,
            );
            break;
          }
        }
      }
    }),
  ).pipe(
    Effect.timeoutOrElse({
      duration: wallLimit,
      orElse: () =>
        Effect.succeed(
          failedWith(
            `The tool ran longer than ${Duration.format(Duration.fromInputUnsafe(wallLimit))}.`,
          ),
        ),
    }),
  );

const make = Effect.sync(() => {
  const perPlugin = new Map<string, number>();
  const starts = new Map<string, Array<number>>();
  let total = 0;

  /** A slot for one worker, released when the caller's scope ends; refused when none is free. */
  const slot = (pluginId: string) =>
    Effect.acquireRelease(
      Effect.flatMap(Clock.currentTimeMillis, (now) => {
        const recent = (starts.get(pluginId) ?? []).filter((at) => now - at < 60_000);
        starts.set(pluginId, recent);
        const running = perPlugin.get(pluginId) ?? 0;
        if (total >= MAX_TOTAL || running >= MAX_PER_PLUGIN || recent.length >= MAX_PER_MINUTE) {
          return Effect.fail(
            pluginError(
              "rate_limited",
              "Too many of this plugin's tools are running; try again shortly.",
            ),
          );
        }
        total += 1;
        perPlugin.set(pluginId, running + 1);
        recent.push(now);
        return Effect.void;
      }),
      () =>
        Effect.sync(() => {
          total -= 1;
          const left = (perPlugin.get(pluginId) ?? 1) - 1;
          if (left === 0) perPlugin.delete(pluginId);
          else perPlugin.set(pluginId, left);
        }),
    );

  const inspect: PluginToolWorkers["Service"]["inspect"] = Effect.fn("PluginToolWorkers.inspect")(
    function* (pluginId, source, toolNames) {
      yield* slot(pluginId);
      const outcome = yield* runWorker(
        { mode: "inspect", source, toolNames: [...toolNames], limits: INSPECT_LIMITS },
        null,
        INSPECT_WALL_LIMIT,
      );
      if (outcome._tag === "failed") {
        return yield* pluginError(
          "invalid_source",
          outcome.message.startsWith("tools.js") ? outcome.message : `tools.js: ${outcome.message}`,
        );
      }
    },
    Effect.scoped,
  );

  const run: PluginToolWorkers["Service"]["run"] = Effect.fn("PluginToolWorkers.run")(function* (
    pluginId,
    options,
  ) {
    yield* slot(pluginId);
    return yield* runWorker(
      {
        mode: "run",
        source: options.source,
        tool: options.tool,
        argumentsJson: options.argumentsJson,
        limits: options.limits ?? TOOL_LIMITS,
      },
      options.host,
      options.wallLimit ?? TOOL_WALL_LIMIT,
    );
  }, Effect.scoped);

  return PluginToolWorkers.of({ inspect, run, running: Effect.sync(() => total) });
});

export const layer = Layer.effect(PluginToolWorkers, make);
