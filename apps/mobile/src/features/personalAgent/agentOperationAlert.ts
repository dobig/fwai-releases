import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { isClientOperationUnknown } from "@t3tools/client-runtime/relay";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { getMessages, msg } from "gt-react-native";

import * as Dialog from "../../components/ui/Dialog";

/**
 * A personal agent action that did not succeed. One sent without an answer is not a failure: the
 * next sync shows what happened.
 */
export async function alertAgentOperationFailure(
  result: AtomCommandResult<unknown, unknown>,
  title: string,
): Promise<void> {
  if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
  const failure = squashAtomCommandFailure(result);
  const m = await getMessages();
  if (isClientOperationUnknown(failure)) {
    Dialog.alert(m(msg("Result unknown")));
    return;
  }
  Dialog.alert(title, errorDisplayMessage(failure, m) ?? m(msg("Try again.")));
}
