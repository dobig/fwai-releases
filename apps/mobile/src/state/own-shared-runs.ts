import { useAtomValue } from "@effect/atom-react";
import { runsStartedBy } from "@t3tools/client-runtime/sharing/shared-threads";
import type { EnvironmentThreadStructure } from "@t3tools/client-runtime/state/models";
import type { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { signedInFwaiUserId, useFwaiAccount } from "../features/cloud/fwaiAccount";
import { useIsSharedEnvironment } from "./sharing";
import { environmentThreadDetails } from "./threads";

const NO_THREAD_STRUCTURE_ATOM = Atom.make<EnvironmentThreadStructure | null>(null);

/**
 * Runs the signed-in account started in a thread of an environment shared with it, which are the
 * runs it may stop, edit or retry. Null in the account's own environments, where every run is.
 */
export function useOwnSharedRuns(
  environmentId: EnvironmentId | null,
  threadId: ThreadId | null,
): ReadonlySet<RunId> | null {
  const shared = useIsSharedEnvironment(environmentId);
  const accountId = signedInFwaiUserId(useFwaiAccount());
  const thread = useAtomValue(
    !shared || environmentId === null || threadId === null
      ? NO_THREAD_STRUCTURE_ATOM
      : environmentThreadDetails.quietThreadAtom({ environmentId, threadId }),
  );
  return shared ? runsStartedBy(thread?.projection, accountId) : null;
}
