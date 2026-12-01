import { useAtomValue } from "@effect/atom-react";
import { approvalAccess } from "@t3tools/client-runtime/sharing/shared-threads";
import { AuthOrchestrationOperateScope, type ScopedThreadRef } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { useEnvironmentScope } from "../../state/session";
import { threadCapabilitiesAtom, threadCapabilitiesKey } from "../../state/sharing";

const NO_THREAD = Atom.make(null);

/**
 * fwai: an approval in a shared thread is the owner's unless the collaborator's share skips the
 * owner. Without a thread, upstream's own `canOperate` decides.
 */
export function useFwaiApprovalAccess(threadRef: ScopedThreadRef | null, canOperate: boolean) {
  const canOperateEnvironment = useEnvironmentScope(
    threadRef?.environmentId ?? null,
    AuthOrchestrationOperateScope,
  );
  const capabilities = useAtomValue(
    threadRef === null ? NO_THREAD : threadCapabilitiesAtom(threadCapabilitiesKey(threadRef)),
  );
  if (capabilities === null) return { canRespond: canOperate, waitingForOwner: false };
  // The owner keeps upstream's rule; a collaborator cannot manage the thread, so its session decides.
  return approvalAccess({
    canOperate: capabilities.manageThread ? canOperate : canOperateEnvironment,
    capabilities,
  });
}
