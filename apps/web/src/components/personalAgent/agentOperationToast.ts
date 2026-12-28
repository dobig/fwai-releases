import { isClientOperationUnknown } from "@t3tools/client-runtime/relay";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { type M, msg } from "gt-react";

import { failureCopy } from "~/fwai/knownCopy";
import { toastManager } from "../ui/toast";

/**
 * A personal agent action that did not succeed. One sent without an answer is not a failure: the
 * next sync shows what happened. Without `copy`, the failure itself is the title.
 */
export function toastAgentOperationFailure(
  result: AtomCommandResult<unknown, unknown>,
  m: M,
  copy?: { readonly title: string; readonly fallback: string },
): void {
  if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
  const failure = squashAtomCommandFailure(result);
  if (isClientOperationUnknown(failure)) {
    toastManager.add({ type: "info", title: m(msg("Result unknown")) });
    return;
  }
  if (copy === undefined) {
    toastManager.add({ type: "error", title: failureCopy(failure, m, m(msg("Try again."))) });
    return;
  }
  toastManager.add({
    type: "error",
    title: copy.title,
    description: failureCopy(failure, m, copy.fallback),
  });
}
