// fwai: in the agent's window, the permission requests of colleagues' approved work, which hangs
// under no window. Drawn like a child thread's, which upstream's ChildThreadApprovals lists.
import { useAtomValue } from "@effect/atom-react";
import type { ChildThreadApproval } from "@t3tools/client-runtime/state/thread-requests";
import { AuthOrchestrationOperateScope, type ScopedThreadRef } from "@t3tools/contracts";

import { useFwaiApprovalAccess } from "../../components/chat/useFwaiApprovalAccess";
import { agentWorkApprovalsAtom } from "../../state/personalAgent";
import { useEnvironmentScope } from "../../state/session";
import { ChildApproval } from "../decisionCard/FwaiChildApproval";

function WorkApproval({ entry }: { readonly entry: ChildThreadApproval }) {
  const canOperate = useEnvironmentScope(entry.thread.environmentId, AuthOrchestrationOperateScope);
  const { canRespond } = useFwaiApprovalAccess(entry.thread, canOperate);
  return <ChildApproval entry={entry} canRespond={canRespond} />;
}

export function FwaiAgentWorkApprovals(props: { readonly threadRef: ScopedThreadRef }) {
  const approvals = useAtomValue(agentWorkApprovalsAtom(props.threadRef));
  if (approvals.length === 0) return null;
  return (
    <div className="mb-2 flex max-h-80 flex-col gap-2 overflow-auto">
      {approvals.map((entry) => (
        <WorkApproval
          key={JSON.stringify([
            entry.thread.environmentId,
            entry.thread.threadId,
            entry.approval.requestId,
          ])}
          entry={entry}
        />
      ))}
    </div>
  );
}
