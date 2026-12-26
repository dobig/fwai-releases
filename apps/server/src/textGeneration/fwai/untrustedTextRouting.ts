// fwai: how TextGeneration routes `generateUntrustedText`. Like a review guide, which needs an
// instance that can investigate, untrusted text needs one that runs without tools; it never falls
// back to an instance that cannot, and fails when none qualifies.
import type { ModelSelection, ProjectId } from "@t3tools/contracts";
import { TextGenerationError } from "@t3tools/contracts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import type {
  ProviderTextGeneration,
  UntrustedTextGenerationInput,
} from "@t3tools/provider-core/server/textGeneration";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import * as Effect from "effect/Effect";

export const UNTRUSTED_TEXT = "generateUntrustedText" as const;

/**
 * TextGeneration's shape: every provider implements untrusted text, but a TextGeneration a test or
 * tool builds by hand need not; its callers treat a missing one as unsupported.
 */
export type Service = Omit<ProviderTextGeneration, typeof UNTRUSTED_TEXT> &
  Partial<Pick<ProviderTextGeneration, typeof UNTRUSTED_TEXT>>;

/** The built-in API text generators send one request with no tools, so they run it too. */
export const textGeneratorService = (runner: TextGenerationOperations.Runner) =>
  TextGenerationOperations.fromRunner("TextGenerator", runner, { supportsUntrustedText: true });

/** The selected instance cannot run untrusted text; a fallback must, or the call fails. */
export const cannotRun = (
  operation: string,
  supported: ReadonlySet<string>,
  selection: Pick<ModelSelection, "instanceId">,
) => operation === UNTRUSTED_TEXT && !supported.has(selection.instanceId);

/** The instances that can run untrusted text now; empty for any other operation. */
export const untrustedTextInstances = Effect.fn("TextGeneration.untrustedTextInstances")(function* (
  operation: string,
  instances: ReadonlyArray<ProviderInstance>,
) {
  if (operation !== UNTRUSTED_TEXT) return new Set<string>();
  const supported = yield* Effect.forEach(instances, (instance) =>
    (instance.supportsUntrustedText ?? Effect.succeed(false)).pipe(
      Effect.map((ok) => (ok ? instance.instanceId : null)),
    ),
  );
  return new Set(supported.filter((id): id is ProviderInstance["instanceId"] => id !== null));
});

export const noUntrustedTextInstance = () =>
  new TextGenerationError({
    operation: UNTRUSTED_TEXT,
    detail:
      "No text generation model can run without tools here. Pick Claude, Codex 0.179 or later, Antigravity or an API text generator as the text generation model.",
  });

type Generate = <A>(
  operation: typeof UNTRUSTED_TEXT,
  selection: ModelSelection,
  projectId: ProjectId | null | undefined,
  invoke: (
    service: ProviderTextGeneration,
    modelSelection: ModelSelection,
  ) => Effect.Effect<A, TextGenerationError>,
) => Effect.Effect<A, TextGenerationError>;

export const untrustedTextMethods = (generate: Generate) => ({
  generateUntrustedText: Effect.fn("TextGeneration.generateUntrustedText")(function (
    input: UntrustedTextGenerationInput,
  ) {
    return generate(
      UNTRUSTED_TEXT,
      input.modelSelection,
      input.projectId,
      (service, modelSelection) => service.generateUntrustedText({ ...input, modelSelection }),
    );
  }),
});
