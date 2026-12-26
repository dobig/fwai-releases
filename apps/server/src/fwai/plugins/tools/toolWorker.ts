// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- the worker entry runs outside Effect, in its own thread.
// fwai: a plugin tool's worker. It runs one call of `tools.js` in a QuickJS engine of its own,
// where no Node global exists, and reaches the server only through JSON text messages. This file
// is never imported by server code: `scripts/fwai-plugin-tool-worker.ts` bundles it with the engine
// into `toolWorkerSource.generated.ts`, which the runner starts as an inline worker.
import * as NodeCrypto from "node:crypto";
import * as NodeWorkerThreads from "node:worker_threads";

import variant from "quickjs-singlefile-mjs-release-sync";
import {
  newQuickJSWASMModuleFromVariant,
  type QuickJSContext,
  type QuickJSDeferredPromise,
  type QuickJSHandle,
} from "quickjs-emscripten-core";

import type { ToolHostReply, ToolWorkerData } from "./toolProtocol.ts";

const data = NodeWorkerThreads.workerData as ToolWorkerData;
const port = NodeWorkerThreads.parentPort!;
const limits = data.limits;
const MAX_ERROR_CHARS = 4096;

let finished = false;
const post = (message: object) => port.postMessage(JSON.stringify(message));
const finish = (message: { readonly _tag: "done"; readonly resultJson: string } | string) => {
  if (finished) return;
  finished = true;
  post(typeof message === "string" ? { _tag: "failed", message } : message);
};

// Defined before plugin code runs, so the tool's `fwai` keeps these even if it replaces globals.
const PRELUDE = `(function (host, log, randomId, now) {
  "use strict";
  const stringify = JSON.stringify;
  const entries = Object.entries;
  const freeze = Object.freeze;
  const isFinite = Number.isFinite;
  const Err = Error;
  const TypeErr = TypeError;
  const request = async (payload) => host(stringify(payload));
  const text = (value, name) => {
    if (typeof value !== "string") throw new TypeErr(name + " must be a string.");
    return value;
  };
  const absent = (value) => value === undefined || value === null;
  const optionalText = (value, name) => (absent(value) ? undefined : text(value, name));
  const jsonValue = (value) => {
    if (stringify(value) !== undefined) return value;
    const error = new Err("Only JSON values can be stored.");
    error.code = "kv_schema";
    throw error;
  };
  const revisionOf = (options) => {
    const revision = absent(options) ? undefined : options.expectedRevision;
    if (absent(revision)) return undefined;
    if (typeof revision !== "number" || !isFinite(revision)) {
      throw new TypeErr("expectedRevision must be a finite number.");
    }
    return revision;
  };
  const storage = freeze({
    get: async (key) => request({ _tag: "storage.get", key: text(key, "key") }),
    list: async (options) =>
      request({
        _tag: "storage.list",
        prefix: absent(options) ? undefined : optionalText(options.prefix, "prefix"),
      }),
    set: async (key, value, options) =>
      request({
        _tag: "storage.set",
        key: text(key, "key"),
        value: jsonValue(value),
        expectedRevision: revisionOf(options),
      }),
    delete: async (key, options) =>
      request({ _tag: "storage.delete", key: text(key, "key"), expectedRevision: revisionOf(options) }),
    update: async (key, fn) => {
      text(key, "key");
      if (typeof fn !== "function") throw new TypeErr("storage.update needs a function.");
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const entry = await storage.get(key);
        const next = await fn(entry === null ? undefined : entry.value);
        if (next === undefined) throw new TypeErr("storage.update's function returned undefined.");
        try {
          return await storage.set(key, next, { expectedRevision: entry === null ? 0 : entry.revision });
        } catch (error) {
          if (!(error !== null && typeof error === "object" && error.code === "kv_conflict")) throw error;
        }
      }
      const error = new Err("The key kept changing; storage.update gave up after 5 tries.");
      error.code = "kv_conflict";
      throw error;
    },
  });
  const fetch = async (url, init) => {
    const options = absent(init) ? {} : init;
    const headers = options.headers;
    return request({
      _tag: "fetch",
      url: text(url, "url"),
      method: optionalText(options.method, "method"),
      headers: absent(headers)
        ? undefined
        : entries(headers).map(([name, value]) => [name, text(value, "A header value")]),
      body: optionalText(options.body, "body"),
    });
  };
  return freeze({ storage, fetch, randomId, now, log: (value) => log(String(value)) });
})`;

const errorText = (context: QuickJSContext, handle: QuickJSHandle): string => {
  const read = (key: string) => {
    const value = context.getProp(handle, key);
    return context.typeof(value) === "string" ? context.getString(value) : undefined;
  };
  let message: string;
  if (context.typeof(handle) === "object") {
    const name = read("name");
    const text = read("message");
    message =
      text === undefined ? "The tool failed." : name === undefined ? text : `${name}: ${text}`;
  } else if (context.typeof(handle) === "string") {
    message = context.getString(handle);
  } else {
    message = "The tool failed.";
  }
  return message.length > MAX_ERROR_CHARS ? `${message.slice(0, MAX_ERROR_CHARS)}…` : message;
};

const utf8Length = (text: string) => Buffer.byteLength(text, "utf8");

async function main() {
  const engine = await newQuickJSWASMModuleFromVariant(variant);
  const runtime = engine.newRuntime();
  runtime.setMemoryLimit(limits.memoryBytes);
  runtime.setMaxStackSize(limits.stackBytes);
  let deadline = 0;
  let spent = 0;
  let interrupted = false;
  runtime.setInterruptHandler(() => {
    if (Date.now() <= deadline) return false;
    interrupted = true;
    return true;
  });
  // The runtime and context are never disposed: freeing them with live handles aborts the
  // engine, and the parent ends this thread, which frees everything.
  const context = runtime.newContext();
  const tooLong = () =>
    spent >= limits.totalMs && limits.totalMs > limits.turnMs
      ? `The tool computed for longer than ${limits.totalMs / 1000} seconds in total.`
      : `The tool computed for longer than ${limits.turnMs} ms without waiting.`;
  /** Every entry into the engine runs under a fresh turn deadline, within the call's total. */
  const enter = <A>(run: () => A): A => {
    const started = Date.now();
    deadline = started + Math.max(0, Math.min(limits.turnMs, limits.totalMs - spent));
    try {
      return run();
    } finally {
      spent += Date.now() - started;
    }
  };
  const drain = (): boolean => {
    const result = enter(() => runtime.executePendingJobs());
    if (interrupted) {
      finish(tooLong());
      return false;
    }
    if (result.error !== undefined) {
      finish(errorText(context, result.error));
      return false;
    }
    return true;
  };

  const json = context.getProp(context.global, "JSON");
  const vmParse = context.getProp(json, "parse");
  const vmStringify = context.getProp(json, "stringify");
  const parseInVm = (text: string) =>
    enter(() => context.callFunction(vmParse, context.undefined, context.newString(text)));

  const evaluate = () => {
    const evaluated = enter(() => context.evalCode(data.source, "tools.js", { type: "module" }));
    if (interrupted) return finish(tooLong());
    if (evaluated.error !== undefined) return finish(errorText(context, evaluated.error));
    if (!drain()) return;
    const loaded = context.getPromiseState(evaluated.value);
    if (loaded.type !== "fulfilled" || loaded.notAPromise !== true) {
      return finish("tools.js cannot use top-level await.");
    }
    return loaded.value;
  };

  if (data.mode === "inspect") {
    const exports = evaluate();
    if (exports === undefined) return;
    for (const name of data.toolNames) {
      if (context.typeof(context.getProp(exports, name)) !== "function") {
        return finish(`tools.js does not export a function named "${name}".`);
      }
    }
    return finish({ _tag: "done", resultJson: "null" });
  }

  const pending = new Map<number, QuickJSDeferredPromise>();
  let nextId = 1;
  let calls = 0;
  let fetches = 0;
  let logs = 0;
  const host = context.newFunction("host", (payload) => {
    if (context.typeof(payload) !== "string") {
      return { error: context.newError("A host call takes JSON text.") };
    }
    let parsed: { readonly _tag?: unknown };
    try {
      parsed = JSON.parse(context.getString(payload)) as { readonly _tag?: unknown };
    } catch {
      return { error: context.newError("A host call takes JSON text.") };
    }
    if (typeof parsed !== "object" || parsed === null) {
      return { error: context.newError("A host call takes a JSON object.") };
    }
    const message = JSON.stringify({ _tag: "host", id: nextId, request: parsed });
    if (calls >= limits.hostCalls) {
      return { error: context.newError(`A tool makes at most ${limits.hostCalls} host calls.`) };
    }
    if (parsed._tag === "fetch" && fetches >= limits.fetches) {
      return { error: context.newError(`A tool makes at most ${limits.fetches} fetches.`) };
    }
    if (pending.size >= limits.inFlight) {
      return {
        error: context.newError(`A tool waits on at most ${limits.inFlight} calls at once.`),
      };
    }
    if (utf8Length(message) > limits.messageBytes) {
      return { error: context.newError(`A host call is at most ${limits.messageBytes} bytes.`) };
    }
    calls += 1;
    if (parsed._tag === "fetch") fetches += 1;
    const deferred = context.newPromise();
    pending.set(nextId, deferred);
    nextId += 1;
    post(JSON.parse(message) as object);
    return deferred.handle;
  });
  const log = context.newFunction("log", (value) => {
    if (logs >= limits.logLines || context.typeof(value) !== "string") return;
    logs += 1;
    post({ _tag: "log", text: context.getString(value).slice(0, limits.logChars) });
  });
  const randomId = context.newFunction("randomId", () =>
    context.newString(NodeCrypto.randomUUID()),
  );
  const now = context.newFunction("now", () => context.newNumber(Date.now()));

  const prelude = enter(() => context.evalCode(PRELUDE, "fwai.js", { type: "global" }));
  if (prelude.error !== undefined) return finish("The tool could not start.");
  const fwai = enter(() =>
    context.callFunction(prelude.value, context.undefined, host, log, randomId, now),
  );
  if (fwai.error !== undefined) return finish("The tool could not start.");
  const exports = evaluate();
  if (exports === undefined) return;
  const tool = context.getProp(exports, data.tool);
  if (context.typeof(tool) !== "function") {
    return finish(`tools.js does not export a function named "${data.tool}".`);
  }
  const args = parseInVm(data.argumentsJson);
  if (args.error !== undefined) return finish("The tool's arguments are not JSON.");

  const called = enter(() => context.callFunction(tool, context.undefined, args.value, fwai.value));
  if (interrupted) return finish(tooLong());
  if (called.error !== undefined) return finish(errorText(context, called.error));
  const result = called.value;

  /** After every drain: settle, keep waiting on host calls, or fail a promise nothing can end. */
  const settle = () => {
    if (finished || !drain()) return;
    const state = context.getPromiseState(result);
    if (state.type === "pending") {
      if (pending.size === 0) finish("The tool never finished.");
      return;
    }
    if (state.type === "rejected") return finish(errorText(context, state.error));
    if (context.typeof(state.value) === "undefined") {
      return finish({ _tag: "done", resultJson: "null" });
    }
    const encoded = enter(() => context.callFunction(vmStringify, context.undefined, state.value));
    if (interrupted) return finish(tooLong());
    if (encoded.error !== undefined) return finish(errorText(context, encoded.error));
    const resultJson =
      context.typeof(encoded.value) === "string" ? context.getString(encoded.value) : "null";
    if (utf8Length(resultJson) > limits.resultBytes) {
      return finish(`A tool's result is at most ${limits.resultBytes} bytes.`);
    }
    finish({ _tag: "done", resultJson });
  };

  port.on("message", (raw: unknown) => {
    if (finished || typeof raw !== "string") return;
    const reply = JSON.parse(raw) as ToolHostReply;
    const deferred = pending.get(reply.id);
    if (deferred === undefined) return;
    pending.delete(reply.id);
    if (reply.ok) {
      const value = parseInVm(JSON.stringify(reply.value ?? null));
      if (value.error !== undefined) return finish("The server's answer could not be read.");
      deferred.resolve(value.value);
    } else {
      const error = context.newError({ name: "FwaiError", message: reply.message });
      context.setProp(error, "code", context.newString(reply.code));
      deferred.reject(error);
    }
    settle();
  });
  settle();
}

main().catch((cause: unknown) => {
  finish(
    cause instanceof Error
      ? `The tool's engine failed: ${cause.message}`
      : "The tool's engine failed.",
  );
});
