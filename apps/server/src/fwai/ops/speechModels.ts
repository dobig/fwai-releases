// fwai: the environment's local speech models for agents, as Settings → Voice manages them:
// transcription (dictation) and synthesis (read aloud). Which model is selected is a setting.
import {
  type FwaiSpeechModelKind,
  type FwaiSpeechModelsToolInput,
  type FwaiSpeechModelsToolResult,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as LocalSpeechSynthesis from "../../speech/LocalSpeechSynthesis.ts";
import * as SpeechService from "../../speech/SpeechService.ts";

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const failed = (error: { readonly _tag: string; readonly message: string }) =>
  new OrchestratorMcpFailure({
    code: "orchestration_error",
    message: error.message === "" ? error._tag : error.message,
  });

const required = <A>(value: A | undefined, name: string) =>
  value === undefined
    ? Effect.fail(invalid(`This action needs \`${name}\`.`))
    : Effect.succeed(value);

const logFailedDownload = (kind: FwaiSpeechModelKind, modelId: string) =>
  Effect.catch((error: { readonly message: string }) =>
    Effect.logWarning("An agent's speech model download failed.", {
      kind,
      modelId,
      reason: error.message,
    }),
  );

const transcription = Effect.fn("FwaiSpeechModels.transcription")(function* (
  input: FwaiSpeechModelsToolInput,
) {
  const speech = yield* SpeechService.SpeechService;
  const models = speech.models(false).pipe(Effect.mapError(failed));
  switch (input.action) {
    case "status":
      return { status: yield* speech.status.pipe(Effect.mapError(failed)) };
    case "list":
      return { models: yield* models };
    case "download": {
      const modelId = yield* required(input.modelId, "modelId");
      // Downloads run for minutes; list shows the progress and cancel stops it.
      yield* speech
        .downloadModel(modelId)
        .pipe(logFailedDownload("transcription", modelId), Effect.forkDetach);
      return { models: yield* models, downloadStarted: true };
    }
    case "cancel":
      return {
        models: yield* speech
          .cancelDownload(yield* required(input.modelId, "modelId"))
          .pipe(Effect.mapError(failed)),
      };
    case "remove":
      return {
        models: yield* speech
          .removeModel(yield* required(input.modelId, "modelId"))
          .pipe(Effect.mapError(failed)),
      };
    case "link":
      return {
        models: yield* speech
          .linkModels(yield* required(input.path, "path"))
          .pipe(Effect.mapError(failed)),
      };
    case "prepare":
      yield* speech.prepareModel.pipe(Effect.mapError(failed));
      return { status: yield* speech.status.pipe(Effect.mapError(failed)) };
    case "unload":
      yield* speech.unloadModel().pipe(Effect.mapError(failed));
      return { status: yield* speech.status.pipe(Effect.mapError(failed)) };
  }
});

const synthesis = Effect.fn("FwaiSpeechModels.synthesis")(function* (
  input: FwaiSpeechModelsToolInput,
) {
  const local = yield* LocalSpeechSynthesis.LocalSpeechSynthesis;
  switch (input.action) {
    case "status":
    case "list":
      return { catalog: yield* local.catalog };
    case "download": {
      const modelId = yield* required(input.modelId, "modelId");
      yield* local
        .download(modelId)
        .pipe(logFailedDownload("synthesis", modelId), Effect.forkDetach);
      return { catalog: yield* local.catalog, downloadStarted: true };
    }
    case "cancel":
      return { catalog: yield* local.cancel(yield* required(input.modelId, "modelId")) };
    case "remove":
      return {
        catalog: yield* local
          .remove(yield* required(input.modelId, "modelId"))
          .pipe(Effect.mapError(failed)),
      };
    case "link":
      return {
        catalog: yield* local
          .link(yield* required(input.path, "path"))
          .pipe(Effect.mapError(failed)),
      };
    case "prepare":
      // No model loads the default one.
      yield* local.prepare(input.modelId ?? "");
      return { catalog: yield* local.catalog };
    case "unload":
      return yield* invalid(
        "Local read-aloud has no unload; unload applies to transcription models.",
      );
  }
});

export const run = Effect.fn("FwaiSpeechModels.run")(function* (input: FwaiSpeechModelsToolInput) {
  const result: FwaiSpeechModelsToolResult =
    input.kind === "synthesis" ? yield* synthesis(input) : yield* transcription(input);
  return result;
});
