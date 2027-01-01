// fwai: a child thread's approval above its parent's composer, drawn like the thread's own approval
// card. ChildThreadApprovals.tsx hands its entry here; the answer goes out the same way.
import { approvalReasonText } from "@t3tools/client-runtime/fwai/approval-reason";
import type { ChildThreadApproval } from "@t3tools/client-runtime/state/thread-requests";
import {
  fullAccessOverrideExplanation,
  PUSH_HOOKS_APPROVAL_QUESTION,
} from "@t3tools/client-runtime/state/thread-requests";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { T, useGT, useMessages, Var } from "gt-react";
import { useContext, useState } from "react";

import { ComposerPendingApprovalActions } from "../../components/chat/ComposerPendingApprovalActions";
import { PushHooksApprovalDetails } from "../../components/chat/PushHooksApprovalDetails";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { AskAnswerContext } from "../botJobs/taskAsksState";
import { failureCopy } from "../knownCopy";
import { ApprovalWhat } from "./ApprovalWhat";
import { FwaiDecisionCard, FwaiDecisionCardActions, FwaiDecisionCardBox } from "./FwaiDecisionCard";

/** Whether ChildThreadApprovals.tsx draws its entries with `ChildApproval`. */
export const on: boolean = true;

export function ChildApproval(props: {
  readonly entry: ChildThreadApproval;
  /** ChildThreadApprovals.tsx's answer to who may respond, shared threads included. */
  readonly canRespond: boolean;
}) {
  const { entry, canRespond } = props;
  const respond = useAtomCommand(threadEnvironment.respondToApproval, { reportFailure: false });
  const gt = useGT();
  const messages = useMessages();
  const [responding, setResponding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const onAnswer = useContext(AskAnswerContext);
  const { approval } = entry;
  return (
    <FwaiDecisionCard
      kind="approval"
      aria-label={gt`Approval from ${{ title: entry.title }}`}
      title={
        <T>
          Approval needed from <Var>{entry.title}</Var>
        </T>
      }
      aside={approval.appName}
    >
      <FwaiDecisionCardBox>
        {approval.pushHooks ? (
          <>
            <p className="text-foreground">{messages(PUSH_HOOKS_APPROVAL_QUESTION)}</p>
            <PushHooksApprovalDetails pushHooks={approval.pushHooks} />
          </>
        ) : (
          <ApprovalWhat reason={approval.reason} text={approval.detail || approval.requestKind} />
        )}
      </FwaiDecisionCardBox>
      {approval.responseCapability !== "live" ? (
        <p className="text-warning">
          <T>Provider process is gone. Interrupt or restart the child thread to respond.</T>
        </p>
      ) : null}
      {approval.reason ? (
        <p className="text-muted-foreground">{approvalReasonText(approval.reason, messages)}</p>
      ) : null}
      {approval.fullAccessOverride ? (
        <p className="text-muted-foreground">
          {fullAccessOverrideExplanation(approval.fullAccessOverride, messages)}
        </p>
      ) : null}
      <FwaiDecisionCardActions>
        <ComposerPendingApprovalActions
          requestId={approval.requestId}
          isResponding={responding}
          canRespond={approval.responseCapability === "live"}
          disabled={!canRespond}
          options={approval.options}
          onRespondToApproval={async (requestId, decision) => {
            if (!canRespond || responding) return;
            setResponding(true);
            setError(null);
            const result = await respond({
              environmentId: entry.thread.environmentId,
              input: { threadId: entry.thread.threadId, requestId, decision },
            });
            if (!isAtomCommandInterrupted(result)) onAnswer?.(result._tag === "Success");
            if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
              setError(
                failureCopy(
                  squashAtomCommandFailure(result),
                  messages,
                  gt`Failed to submit approval decision.`,
                ),
              );
            }
            setResponding(false);
            return result;
          }}
        />
      </FwaiDecisionCardActions>
      {error !== null ? (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      ) : null}
    </FwaiDecisionCard>
  );
}
