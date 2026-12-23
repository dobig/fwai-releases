// fwai: the field an action of an action-keyed tool needs, refused by name when it is missing.
import { OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

export const required = <I extends { readonly action?: string | undefined }, K extends keyof I>(
  input: I,
  key: K,
): Effect.Effect<NonNullable<I[K]>, OrchestratorMcpFailure> => {
  const value = input[key];
  return value === undefined || value === null
    ? Effect.fail(
        new OrchestratorMcpFailure({
          code: "invalid_request",
          message: `${input.action ?? "This call"} needs \`${String(key)}\`.`,
        }),
      )
    : Effect.succeed(value as NonNullable<I[K]>);
};
