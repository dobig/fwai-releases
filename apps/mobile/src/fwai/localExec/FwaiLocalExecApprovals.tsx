// fwai: a cloud thread's `run_on_local` commands waiting for the owner, as ordinary command
// approvals above the composer. The answer goes to `fwai.localExec.decide`; collaborators and
// read-only sessions see the approval but cannot answer it.
import { useAtomValue } from "@effect/atom-react";
import {
  fwaiLocalExecApprovalAccess,
  fwaiLocalExecPendingApproval,
  fwaiLocalExecutionIdOf,
} from "@t3tools/client-runtime/state/fwai-local-exec";
import type {
  EnvironmentId,
  ProviderApprovalDecision,
  RuntimeRequestId,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { PendingApprovalCard } from "../../features/threads/PendingApprovalCard";
import { useIsSharedEnvironment } from "../../state/sharing";
import { useAtomCommand } from "../../state/use-atom-command";
import { useFwaiEnvironmentLabel } from "../localTarget/useFwaiEnvironmentLabel";
import { fwaiLocalExec } from "./localExecState";
import { useFwaiLocalExecCards } from "./useFwaiLocalExecRows";

const QUIET = { reportFailure: false } as const;

/** Only the owner approves commands on their computer. */
function useCanDecide(environmentId: EnvironmentId): boolean {
  const permitted = useAtomValue(fwaiLocalExec.decide.permissionAtom(environmentId));
  const shared = useIsSharedEnvironment(environmentId);
  return fwaiLocalExecApprovalAccess({
    canOperate: true,
    canDecide: permitted,
    sharedEnvironment: shared,
  }).canRespond;
}

export function FwaiLocalExecApprovals(props: { readonly threadRef: ScopedThreadRef | null }) {
  if (props.threadRef === null) return null;
  return <Approvals threadRef={props.threadRef} />;
}

function Approvals(props: { readonly threadRef: ScopedThreadRef }) {
  const m = useMessages();
  const environmentLabel = useFwaiEnvironmentLabel();
  const { environmentId } = props.threadRef;
  const cards = useFwaiLocalExecCards(props.threadRef);
  const canDecide = useCanDecide(environmentId);
  const decide = useAtomCommand(fwaiLocalExec.decide, QUIET);
  const [responding, setResponding] = useState<RuntimeRequestId | null>(null);
  const waiting = cards.filter((card) => card.status === "awaiting-approval");
  if (waiting.length === 0) return null;
  const respond = async (requestId: RuntimeRequestId, decision: ProviderApprovalDecision) => {
    const executionId = fwaiLocalExecutionIdOf(requestId);
    if (executionId === null || !canDecide || responding !== null) return;
    setResponding(requestId);
    const approve = decision === "accept" || decision === "acceptForSession";
    const result = await decide({
      environmentId,
      input: { executionId, decision: approve ? "approve" : "deny" },
    });
    setResponding(null);
    return result;
  };
  return (
    <View className="gap-2 px-3.5 pb-2">
      {waiting.map((card) => (
        <PendingApprovalCard
          key={card.executionId}
          canOperateThread={canDecide}
          approval={fwaiLocalExecPendingApproval(card, m, environmentLabel)}
          respondingApprovalId={responding}
          onRespond={respond}
        />
      ))}
    </View>
  );
}
