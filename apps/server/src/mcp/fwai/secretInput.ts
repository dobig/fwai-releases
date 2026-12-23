// fwai: how the vault and credentials tools take a secret: as written, or from a `request_secret`
// ref, which only the thread that asked may spend once. Errors never carry the value.
import { type FwaiSecretInput, OrchestratorMcpFailure, type ProjectId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as SecretRequests from "../../secrets/SecretRequests.ts";

export const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

export const failed = (message: string) =>
  new OrchestratorMcpFailure({ code: "orchestration_error", message });

/** Refuses a ref before anything is written, so a call that would fail never spends one. */
export const checkSecretInput = (
  input: FwaiSecretInput | null | undefined,
  projectId: ProjectId | undefined,
) =>
  input !== null && input !== undefined && "secretRef" in input && projectId === undefined
    ? Effect.fail(invalid("A `secretRef` can only be used from the thread that asked for it."))
    : Effect.void;

/** Spends a ref: run it last, after every check the write makes. */
export const resolveSecretInput = Effect.fn("FwaiSecretInput.resolve")(function* (
  input: FwaiSecretInput,
  projectId: ProjectId | undefined,
) {
  if ("value" in input) return input.value;
  if (projectId === undefined) {
    return yield* invalid("A `secretRef` can only be used from the thread that asked for it.");
  }
  const secretRequests = yield* SecretRequests.SecretRequests;
  return yield* secretRequests
    .consume({ ref: input.secretRef, projectId })
    .pipe(Effect.mapError((error) => invalid(error.message)));
});
