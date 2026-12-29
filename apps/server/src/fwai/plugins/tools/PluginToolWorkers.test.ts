// fwai: the isolated engine plugin tools run in. No Node global is reachable; computing, memory,
// stack, results, host calls and messages are bounded; waiting on the server costs no computing;
// every call ends its worker, and the server's event loop stays responsive meanwhile.
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";

import type { ToolHostRequest } from "./toolProtocol.ts";
import {
  layer as workersLayer,
  PluginToolWorkers,
  type ToolHost,
  type ToolOutcome,
} from "./PluginToolWorkers.ts";

const TOOL_TEST_LIMITS = {
  turnMs: 2_000,
  totalMs: 5_000,
  memoryBytes: 32 * 1024 * 1024,
  stackBytes: 128 * 1024,
  hostCalls: 100,
  fetches: 10,
  inFlight: 4,
  messageBytes: 300 * 1024,
  resultBytes: 32 * 1024,
  logLines: 20,
  logChars: 500,
};

const noHost: ToolHost = {
  handle: () => Effect.succeed(null),
  log: () => Effect.void,
};

const run = (source: string, host: ToolHost = noHost, args: unknown = {}, pluginId = "probe") =>
  Effect.flatMap(PluginToolWorkers, (workers) =>
    workers.run(pluginId, { source, tool: "probe", argumentsJson: JSON.stringify(args), host }),
  );

const failedMessage = (outcome: ToolOutcome) =>
  outcome._tag === "failed" ? outcome.message : `succeeded with ${JSON.stringify(outcome.result)}`;

const resultOf = (outcome: ToolOutcome) => {
  assert.strictEqual(outcome._tag, "done", failedMessage(outcome));
  return outcome._tag === "done" ? outcome.result : undefined;
};

/**
 * The longest the server thread computes between two turns of its event loop. Wall-clock delay
 * also counts the time a busy machine gives the thread no CPU; this does not.
 */
const sampleThreadComputing = () => {
  let longestMs = 0;
  let last = process.threadCpuUsage();
  // oxlint-disable-next-line effecttsgo/global-timers -- it samples real event loop turns; a Schedule would run as fibers inside what it measures.
  const turns = setInterval(() => {
    const now = process.threadCpuUsage();
    longestMs = Math.max(longestMs, (now.user - last.user + now.system - last.system) / 1000);
    last = now;
  }, 1);
  return {
    stop: () => clearInterval(turns),
    longestMs: () => longestMs,
  };
};

describe("PluginToolWorkers", () => {
  it.live("reaches no Node global and returns what the tool returns", () =>
    Effect.gen(function* () {
      const result = resultOf(
        yield* run(
          `export async function probe(args) {
          return {
            echo: args.value,
            globals: [typeof process, typeof require, typeof fetch, typeof setTimeout,
              typeof crypto, typeof WebAssembly, typeof console, typeof TextEncoder, typeof URL,
              typeof globalThis.std, typeof globalThis.os, typeof Buffer],
          };
        }`,
          noHost,
          { value: "hi" },
        ),
      );
      assert.deepStrictEqual(result, { echo: "hi", globals: Array(12).fill("undefined") });
    }).pipe(Effect.provide(workersLayer)),
  );

  it.live("bounds computing, memory, stack and the result, and refuses top-level await", () =>
    Effect.gen(function* () {
      const cases: ReadonlyArray<readonly [string, string, RegExp]> = [
        ["loop", "export function probe() { for (;;) {} }", /longer than 2000 ms/],
        [
          "regex",
          "export function probe() { return /(a+)+$/.test('a'.repeat(40) + 'b'); }",
          /longer than 2000 ms/,
        ],
        [
          "memory",
          "export function probe() { const all = []; for (;;) all.push(new Array(1e5).fill(1)); }",
          /out of memory/,
        ],
        [
          "deep recursion",
          "export function probe() { const down = (n) => down(n + 1) + 1; return down(0); }",
          /stack overflow/,
        ],
        [
          "20,000-deep JSON.parse",
          "export function probe() { return JSON.parse('['.repeat(20000) + ']'.repeat(20000)); }",
          /stack overflow/,
        ],
        ["top-level await", "await 0; export function probe() {}", /top-level await/],
        ["huge result", "export function probe() { return 'x'.repeat(40000); }", /at most 32768/],
        [
          "never-settling promise",
          "export function probe() { return new Promise(() => {}); }",
          /never finished/,
        ],
        ["a throw", "export function probe() { throw new TypeError('nope'); }", /TypeError: nope/],
        ["an import", "import x from 'node:fs'; export function probe() {}", /could not load/],
      ];
      for (const [name, source, expected] of cases) {
        const outcome = yield* run(source);
        assert.match(failedMessage(outcome), expected, name);
      }
      const caught = resultOf(
        yield* run(`export function probe() {
          try { const all = []; for (;;) all.push(new Array(1e5).fill(1)); }
          catch (error) { return String(error); }
        }`),
      );
      assert.match(String(caught), /out of memory/);
    }).pipe(Effect.provide(workersLayer)),
  );

  it.live("caps host calls, calls at once and message size inside the engine", () =>
    Effect.gen(function* () {
      const flood = resultOf(
        yield* run(`export async function probe(args, fwai) {
          let made = 0;
          for (;;) {
            try { await fwai.storage.get("k"); made += 1; }
            catch (error) { return made + ": " + error.message; }
          }
        }`),
      );
      assert.strictEqual(flood, "100: A tool makes at most 100 host calls.");
      const gate = yield* Deferred.make<void>();
      const waiting: ToolHost = {
        handle: () => Deferred.await(gate).pipe(Effect.as(null)),
        log: () => Effect.void,
      };
      const atOnce = yield* run(
        `export async function probe(args, fwai) {
          const calls = [1, 2, 3, 4].map(() => fwai.storage.get("k"));
          try { await fwai.storage.get("k"); return "fifth ran"; }
          catch (error) { return error.message; }
        }`,
        waiting,
      ).pipe(Effect.forkChild);
      const atOnceResult = resultOf(yield* Fiber.join(atOnce));
      assert.strictEqual(atOnceResult, "A tool waits on at most 4 calls at once.");
      const oversize = resultOf(
        yield* run(`export async function probe(args, fwai) {
          try { await fwai.storage.set("k", "x".repeat(400 * 1024)); return "sent"; }
          catch (error) { return error.message; }
        }`),
      );
      assert.strictEqual(oversize, "A host call is at most 307200 bytes.");
    }).pipe(Effect.provide(workersLayer)),
  );

  it.live("hands a __proto__ payload over as data, never as a prototype", () =>
    Effect.gen(function* () {
      const seen: Array<ToolHostRequest> = [];
      const host: ToolHost = {
        handle: (request) => Effect.sync(() => seen.push(request)).pipe(Effect.as({ revision: 1 })),
        log: () => Effect.void,
      };
      resultOf(
        yield* run(
          `export async function probe(args, fwai) {
            await fwai.storage.set("k", JSON.parse('{"__proto__": {"polluted": true}}'));
            await fwai.fetch("https://api.example.com/", {
              headers: JSON.parse('{"__proto__": "x", "x-ok": "1"}'),
            });
          }`,
          host,
        ),
      );
      const [set, fetch] = seen;
      assert.strictEqual(set?._tag, "storage.set");
      const value = set?._tag === "storage.set" ? (set.value as object) : {};
      assert.strictEqual(Object.getPrototypeOf(value), Object.prototype);
      assert.isTrue(Object.hasOwn(value, "__proto__"));
      assert.isUndefined(({} as { polluted?: boolean }).polluted);
      assert.deepStrictEqual(fetch?._tag === "fetch" ? fetch.headers : [], [
        ["__proto__", "x"],
        ["x-ok", "1"],
      ]);
    }).pipe(Effect.provide(workersLayer)),
  );

  it.live("rejects non-JSON values and mistyped options inside the tool, as in the page", () =>
    Effect.gen(function* () {
      const seen: Array<ToolHostRequest> = [];
      const host: ToolHost = {
        handle: (request) =>
          Effect.sync(() => seen.push(request)).pipe(
            Effect.as(
              request._tag === "storage.get"
                ? null
                : request._tag === "fetch"
                  ? { status: 200, headers: {}, text: "ok" }
                  : { revision: 1 },
            ),
          ),
        log: () => Effect.void,
      };
      const result = resultOf(
        yield* run(
          `export async function probe(args, fwai) {
            const attempt = async (run) => {
              try { await run(); return "ok"; }
              catch (error) { return error.code === undefined ? error.name : error.code; }
            };
            return [
              await attempt(() => fwai.storage.set("k", undefined)),
              await attempt(() => fwai.storage.set("k", () => 1)),
              await attempt(() => fwai.storage.set("k", Symbol("s"))),
              await attempt(() => fwai.storage.update("k", () => () => 1)),
              await attempt(() => fwai.storage.set("k", 1, { expectedRevision: NaN })),
              await attempt(() => fwai.storage.delete("k", { expectedRevision: "1" })),
              await attempt(() => fwai.storage.list({ prefix: 5 })),
              await attempt(() => fwai.fetch("https://api.example.com/", { method: 1 })),
              await attempt(() => fwai.storage.list({ prefix: null })),
              await attempt(() => fwai.storage.set("k", 1, { expectedRevision: null })),
              await attempt(() => fwai.fetch("https://api.example.com/", { method: null })),
            ];
          }`,
          host,
        ),
      );
      assert.deepStrictEqual(result, [
        "kv_schema",
        "kv_schema",
        "kv_schema",
        "kv_schema",
        "TypeError",
        "TypeError",
        "TypeError",
        "TypeError",
        "ok",
        "ok",
        "ok",
      ]);
      assert.deepStrictEqual(
        seen.map((request) => request._tag),
        ["storage.get", "storage.list", "storage.set", "fetch"],
      );
    }).pipe(Effect.provide(workersLayer)),
  );

  it.live("waits on a host call without spending its computing time", () =>
    Effect.gen(function* () {
      const workers = yield* PluginToolWorkers;
      // The host answers only after another worker computes for its full 2 s turn: waiting on
      // it is twice this call's whole 1 s computing budget.
      const slow: ToolHost = {
        handle: () =>
          workers
            .run("busy", {
              source: "export function probe() { for (;;) {} }",
              tool: "probe",
              argumentsJson: "{}",
              host: noHost,
            })
            .pipe(Effect.as({ status: 200, headers: {}, text: "ok" })),
        log: () => Effect.void,
      };
      const outcome = yield* workers.run("probe", {
        source: `export async function probe(args, fwai) {
          return (await fwai.fetch("https://api.example.com/")).text;
        }`,
        tool: "probe",
        argumentsJson: "{}",
        host: slow,
        limits: { ...TOOL_TEST_LIMITS, turnMs: 500, totalMs: 1_000 },
      });
      assert.strictEqual(resultOf(outcome), "ok");
    }).pipe(Effect.provide(workersLayer)),
  );

  it.live("leaves no worker behind after 50 calls and keeps the event loop responsive", () =>
    Effect.gen(function* () {
      const workers = yield* PluginToolWorkers;
      const computing = sampleThreadComputing();
      const outcomes = yield* Effect.forEach(
        Array.from({ length: 50 }, (_, index) => index),
        (index) =>
          run(
            index % 2 === 0
              ? "export function probe() { let n = 0; for (let i = 0; i < 1e6; i++) n += i; return n; }"
              : "export function probe() { for (;;) {} }",
            noHost,
            {},
            `probe-${index}`,
          ).pipe(Effect.map((outcome) => outcome._tag)),
        { concurrency: 4 },
      ).pipe(Effect.ensuring(Effect.sync(computing.stop)));
      assert.strictEqual(outcomes.filter((tag) => tag === "done").length, 25);
      assert.strictEqual(yield* workers.running, 0);
      // `running` counts slots; the diagnostic report lists the worker threads still alive.
      const report = process.report.getReport();
      const alive =
        "workers" in report && Array.isArray(report.workers) ? report.workers.length : -1;
      assert.strictEqual(alive, 0, "worker threads still alive");
      assert.isBelow(
        computing.longestMs(),
        50,
        "the server thread's computing between event loop turns in ms",
      );
    }).pipe(Effect.provide(workersLayer)),
  );

  it.live("allows 2 workers per plugin and 4 in all, and refuses past them", () =>
    Effect.gen(function* () {
      const workers = yield* PluginToolWorkers;
      const gate = yield* Deferred.make<void>();
      const waiting = yield* Queue.unbounded<void>();
      const held: ToolHost = {
        handle: () =>
          Queue.offer(waiting, undefined).pipe(
            Effect.andThen(Deferred.await(gate)),
            Effect.as(null),
          ),
        log: () => Effect.void,
      };
      const waitSource = "export async function probe(a, fwai) { await fwai.storage.get('k'); }";
      const started = yield* Effect.forEach(["a", "a", "b", "b"], (pluginId) =>
        run(waitSource, held, {}, pluginId).pipe(Effect.forkChild),
      );
      for (const _ of started) yield* Queue.take(waiting);
      const samePlugin = yield* Effect.exit(run(waitSource, noHost, {}, "a"));
      const another = yield* Effect.exit(run(waitSource, noHost, {}, "c"));
      for (const exit of [samePlugin, another]) {
        assert.isTrue(Exit.isFailure(exit));
        if (Exit.isFailure(exit) && exit.cause.reasons[0]?._tag === "Fail") {
          assert.strictEqual(exit.cause.reasons[0].error.code, "rate_limited");
        }
      }
      yield* Deferred.succeed(gate, undefined);
      for (const fiber of started) resultOf(yield* Fiber.join(fiber));
      assert.strictEqual(yield* workers.running, 0);
    }).pipe(Effect.provide(workersLayer)),
  );

  it.live("inspects tools.js with no host functions", () =>
    Effect.gen(function* () {
      const workers = yield* PluginToolWorkers;
      yield* workers.inspect("probe", "export function a() {} export async function b() {}", [
        "a",
        "b",
      ]);
      for (const [source, expected] of [
        ["export function a() {} export const b = 1;", /does not export a function named "b"/],
        ["await 0; export function a() {} export function b() {}", /top-level await/],
        ["for (;;) {}", /longer than 500 ms/],
      ] as const) {
        const exit = yield* Effect.exit(workers.inspect("probe", source, ["a", "b"]));
        assert.isTrue(Exit.isFailure(exit));
        if (Exit.isFailure(exit) && exit.cause.reasons[0]?._tag === "Fail") {
          assert.strictEqual(exit.cause.reasons[0].error.code, "invalid_source");
          assert.match(exit.cause.reasons[0].error.message, expected);
        }
      }
    }).pipe(Effect.provide(workersLayer)),
  );
});
