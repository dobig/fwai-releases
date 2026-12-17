import { useAtomValue } from "@effect/atom-react";
import { approvalAccess } from "@t3tools/client-runtime/sharing/shared-threads";
import {
  fwaiLocalExecApprovalAccess,
  fwaiLocalExecutionIdOf,
} from "@t3tools/client-runtime/state/fwai-local-exec";
import {
  AuthOrchestrationOperateScope,
  type RuntimeRequestId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { fwaiLocalExec } from "../../fwai/localExec/localExecState";
import { useEnvironmentScope } from "../../state/session";
import {
  isSharedEnvironmentAtom,
  threadCapabilitiesAtom,
  threadCapabilitiesKey,
} from "../../state/sharing";

const NO_THREAD = Atom.make(null);
const NO_ENVIRONMENT = Atom.make(false);

/**
 * fwai: an approval in a shared thread is the owner's unless the collaborator's share skips the
 * owner. Without a thread, upstream's own `canOperate` decides. A command on the owner's computer
 * (`run_on_local`) is only ever the owner's to approve.
 */
export function useFwaiApprovalAccess(
  threadRef: ScopedThreadRef | null,
  canOperate: boolean,
  requestId?: RuntimeRequestId,
) {
  const canOperateEnvironment = useEnvironmentScope(
    threadRef?.environmentId ?? null,
    AuthOrchestrationOperateScope,
  );
  const capabilities = useAtomValue(
    threadRef === null ? NO_THREAD : threadCapabilitiesAtom(threadCapabilitiesKey(threadRef)),
  );
  const canDecideLocal = useAtomValue(
    threadRef === null
      ? NO_ENVIRONMENT
      : fwaiLocalExec.decide.permissionAtom(threadRef.environmentId),
  );
  const shared = useAtomValue(
    threadRef === null ? NO_ENVIRONMENT : isSharedEnvironmentAtom(threadRef.environmentId),
  );
  if (requestId !== undefined && fwaiLocalExecutionIdOf(requestId) !== null) {
    return fwaiLocalExecApprovalAccess({
      canOperate,
      canDecide: canDecideLocal,
      sharedEnvironment: shared,
    });
  }
  if (capabilities === null) return { canRespond: canOperate, waitingForOwner: false };
  // The owner keeps upstream's rule; a collaborator cannot manage the thread, so its session decides.
  return approvalAccess({
    canOperate: capabilities.manageThread ? canOperate : canOperateEnvironment,
    capabilities,
  });
}
