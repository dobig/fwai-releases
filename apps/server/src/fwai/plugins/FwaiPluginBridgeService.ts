// fwai: what a plugin's frame may do through the client: read the environment's name, list and
// read threads, start or continue one, keep its KV store and generate text. Each call needs the
// permission the owner granted; text generation runs without tools in an empty private folder
// through TextGeneration's own providers, within fixed size, time, concurrency and rate limits.
import {
  FWAI_PLUGIN_MAX_MODEL_TEXT_BYTES,
  type FwaiPluginBridgeReadOp,
  type FwaiPluginBridgeReadResult,
  type FwaiPluginBridgeWriteOp,
  type FwaiPluginBridgeWriteResult,
  type FwaiPluginError,
  type FwaiPluginModelGenerateInput,
  type FwaiPluginModelGenerateResult,
  fwaiSafeJsonSchemaMatches,
} from "@t3tools/contracts";
import { extractJsonObject } from "@t3tools/shared/schemaJson";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as TextGeneration from "../../textGeneration/TextGeneration.ts";
import { isCollaboratorPrincipal } from "../../threadShare/ThreadAccessPolicy.ts";
import { FwaiPluginService, type PluginCaller } from "./FwaiPluginService.ts";
import { FwaiPluginThreads } from "./FwaiPluginThreads.ts";
import { pluginError } from "./pluginStore.ts";

export const MODEL_LIMITS = {
  pluginConcurrent: 2,
  pluginPerMinute: 15,
  environmentConcurrent: 4,
  environmentPerMinute: 30,
  timeout: "60 seconds",
} as const;
const MINUTE_MS = 60_000;
const DEFAULT_LIST_LIMIT = 50;

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const utf8Bytes = (value: string) => new TextEncoder().encode(value).byteLength;

export class FwaiPluginBridgeService extends Context.Service<
  FwaiPluginBridgeService,
  {
    readonly read: (
      caller: PluginCaller,
      input: { readonly pluginId: string; readonly op: FwaiPluginBridgeReadOp },
    ) => Effect.Effect<FwaiPluginBridgeReadResult, FwaiPluginError>;
    readonly write: (
      caller: PluginCaller,
      input: { readonly pluginId: string; readonly op: FwaiPluginBridgeWriteOp },
    ) => Effect.Effect<FwaiPluginBridgeWriteResult, FwaiPluginError>;
    readonly generate: (
      caller: PluginCaller,
      input: FwaiPluginModelGenerateInput,
    ) => Effect.Effect<FwaiPluginModelGenerateResult, FwaiPluginError>;
  }
>()("t3/fwai/plugins/FwaiPluginBridgeService") {}

/** Calls in flight and the start times of the last minute's calls, per plugin and in all. */
export const makeModelGate = () => {
  const running = new Map<string, number>();
  const started = new Map<string, Array<number>>();
  let runningAll = 0;
  let startedAll: Array<number> = [];
  const enter = (pluginId: string, now: number) => {
    const recent = (started.get(pluginId) ?? []).filter((at) => now - at < MINUTE_MS);
    startedAll = startedAll.filter((at) => now - at < MINUTE_MS);
    if (
      (running.get(pluginId) ?? 0) >= MODEL_LIMITS.pluginConcurrent ||
      runningAll >= MODEL_LIMITS.environmentConcurrent
    ) {
      return "Too many text generations are running; try again when one ends.";
    }
    if (
      recent.length >= MODEL_LIMITS.pluginPerMinute ||
      startedAll.length >= MODEL_LIMITS.environmentPerMinute
    ) {
      return "Too many text generations this minute; try again shortly.";
    }
    recent.push(now);
    startedAll.push(now);
    started.set(pluginId, recent);
    running.set(pluginId, (running.get(pluginId) ?? 0) + 1);
    runningAll += 1;
    return null;
  };
  const leave = (pluginId: string) => {
    running.set(pluginId, Math.max(0, (running.get(pluginId) ?? 1) - 1));
    runningAll = Math.max(0, runningAll - 1);
  };
  return { enter, leave };
};

const jsonInstruction = (schema: object) =>
  `\n\nYour answer must be one JSON value matching this JSON Schema, with nothing around it:\n${JSON.stringify(schema)}`;

const make = Effect.fn("FwaiPluginBridgeService.make")(function* () {
  const plugins = yield* FwaiPluginService;
  const threads = yield* FwaiPluginThreads;
  const textGeneration = yield* TextGeneration.TextGeneration;
  const settings = yield* ServerSettings.ServerSettingsService;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const gate = makeModelGate();
  const scratchRoot = path.join(config.stateDir, "plugins", ".tmp");

  const ownerOnly = (caller: PluginCaller) =>
    isCollaboratorPrincipal(caller.principal)
      ? Effect.fail(pluginError("permission_denied", "Only the environment's owner runs plugins."))
      : Effect.void;

  const read: FwaiPluginBridgeService["Service"]["read"] = Effect.fn("FwaiPluginBridge.read")(
    function* (caller, input) {
      yield* ownerOnly(caller);
      const op = input.op;
      switch (op._tag) {
        case "environment.getInfo": {
          yield* plugins.requireUsable(input.pluginId, "environment:read");
          const descriptor = yield* environment.getDescriptor;
          // Only a name: never the host's paths.
          return { _tag: op._tag, id: descriptor.environmentId, name: descriptor.label };
        }
        case "threads.list": {
          yield* plugins.requireUsable(input.pluginId, "threads:read");
          return { _tag: op._tag, threads: yield* threads.list(op.limit ?? DEFAULT_LIST_LIMIT) };
        }
        case "threads.getMessages": {
          yield* plugins.requireUsable(input.pluginId, "threads:read");
          return {
            _tag: op._tag,
            messages: yield* threads.messages(op.threadId, op.limit ?? DEFAULT_LIST_LIMIT),
          };
        }
        case "storage.get": {
          yield* plugins.requireUsable(input.pluginId, "storage:kv");
          return { _tag: op._tag, entry: yield* plugins.kvGet(input.pluginId, op.key) };
        }
        case "storage.list": {
          yield* plugins.requireUsable(input.pluginId, "storage:kv");
          return { _tag: op._tag, entries: yield* plugins.kvList(input.pluginId) };
        }
      }
    },
  );

  const write: FwaiPluginBridgeService["Service"]["write"] = Effect.fn("FwaiPluginBridge.write")(
    function* (caller, input) {
      yield* ownerOnly(caller);
      const op = input.op;
      switch (op._tag) {
        case "storage.set": {
          yield* plugins.requireUsable(input.pluginId, "storage:kv");
          const written = yield* plugins.kvSet({
            pluginId: input.pluginId,
            key: op.key,
            value: op.value,
            expectedRevision: op.expectedRevision,
            by: "plugin",
          });
          return { _tag: op._tag, revision: written.revision };
        }
        case "storage.delete": {
          yield* plugins.requireUsable(input.pluginId, "storage:kv");
          const deleted = yield* plugins.kvDelete({
            pluginId: input.pluginId,
            key: op.key,
            expectedRevision: op.expectedRevision,
            by: "plugin",
          });
          return { _tag: op._tag, revision: deleted.revision };
        }
        case "threads.create": {
          yield* plugins.requireUsable(input.pluginId, "threads:write");
          return { _tag: op._tag, threadId: yield* threads.create(op.projectId, op.message) };
        }
        case "threads.sendMessage": {
          yield* plugins.requireUsable(input.pluginId, "threads:write");
          return { _tag: op._tag, threadId: yield* threads.send(op.threadId, op.text) };
        }
      }
    },
  );

  /** An empty folder of its own under the userdata folder, outside the shared temp folders. */
  const scratchFolder = Effect.acquireRelease(
    Effect.gen(function* () {
      const folder = path.join(scratchRoot, yield* random.uuidV4());
      yield* fs.makeDirectory(folder, { recursive: true, mode: 0o700 });
      return folder;
    }),
    (folder) =>
      Effect.all([
        fs.remove(folder, { recursive: true }),
        fs.remove(`${folder}-codex-home`, { recursive: true }),
      ]).pipe(Effect.ignore),
  );

  const generate: FwaiPluginBridgeService["Service"]["generate"] = Effect.fn(
    "FwaiPluginBridge.generate",
  )(function* (caller, input) {
    yield* ownerOnly(caller);
    yield* plugins.requireUsable(input.pluginId, "model:generate");
    const refused = gate.enter(input.pluginId, yield* Clock.currentTimeMillis);
    if (refused !== null) return yield* pluginError("rate_limited", refused);
    return yield* Effect.gen(function* () {
      const modelSelection =
        input.modelSelection ??
        (yield* settings.getSettings.pipe(
          Effect.mapError(() => pluginError("model_failed", "Settings could not be read.")),
        )).textGenerationModelSelection;
      const cwd = yield* scratchFolder.pipe(
        Effect.mapError(() => pluginError("model_failed", "Could not prepare the run.")),
      );
      const generateUntrusted = textGeneration.generateUntrustedText;
      if (generateUntrusted === undefined) {
        return yield* pluginError(
          "unsupported",
          "This environment cannot generate text for plugins.",
        );
      }
      const result = yield* generateUntrusted({
        cwd,
        system: `${input.system ?? ""}${input.jsonSchema ? jsonInstruction(input.jsonSchema) : ""}`,
        prompt: input.prompt,
        modelSelection,
      }).pipe(
        Effect.timeoutOrElse({
          duration: MODEL_LIMITS.timeout,
          orElse: () =>
            Effect.fail(
              pluginError("model_failed", "Text generation took longer than 60 seconds."),
            ),
        }),
        Effect.mapError((cause) =>
          cause._tag === "FwaiPluginError"
            ? cause
            : pluginError("model_failed", cause.detail ?? "Text generation failed."),
        ),
      );
      if (utf8Bytes(result.text) > FWAI_PLUGIN_MAX_MODEL_TEXT_BYTES) {
        return yield* pluginError("model_failed", "The reply is longer than 32 KiB.");
      }
      if (input.jsonSchema === undefined) return { text: result.text };
      const parsed = decodeJson(extractJsonObject(result.text));
      if (Option.isNone(parsed) || !fwaiSafeJsonSchemaMatches(input.jsonSchema, parsed.value)) {
        return yield* pluginError("model_failed", "The reply does not match the JSON Schema.");
      }
      return { text: result.text, json: parsed.value };
    }).pipe(Effect.scoped, Effect.ensuring(Effect.sync(() => gate.leave(input.pluginId))));
  });

  return FwaiPluginBridgeService.of({ read, write, generate });
});

export const layer = Layer.effect(FwaiPluginBridgeService, make());
