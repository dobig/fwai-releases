// fwai: `run_on_local` in the thread timeline. Each call reads as an ordinary command row, its
// approval as an ordinary command approval answered with `fwai.localExec.decide`, and its output,
// when the row opens, comes from the cloud's card and log for it.
import { useAtomValue } from "@effect/atom-react";
import {
  applyFwaiLocalExecTurnItems,
  fwaiLocalExecNotes,
  fwaiLocalExecPendingApproval,
  fwaiLocalExecutionIdOf,
  linkFwaiLocalExecItems,
} from "@t3tools/client-runtime/state/fwai-local-exec";
import type {
  FwaiLocalExecCard,
  OrchestrationV2ProjectedTurnItem,
  ProviderApprovalDecision,
  RuntimeRequestId,
  ScopedThreadRef,
  TurnItemId,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { useMessages } from "gt-react";
import { type ComponentProps, useState } from "react";

import type { MessagesTimeline } from "../../components/chat/MessagesTimeline";
import type { TurnItemSource } from "../../components/chat/timelineRowContext";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useServerConfigs, useTimelineVisibleTurnItems } from "../../state/entities";
import { useAtomCommand } from "../../state/use-atom-command";
import { useFwaiEnvironmentLabel } from "../localTarget/useFwaiEnvironmentLabel";
import { useFwaiConfirmCardTimeline } from "../confirmCards/useFwaiConfirmCards";
import { fwaiLocalExec } from "./localExecState";

type TimelineProps = ComponentProps<typeof MessagesTimeline>;
type ApprovalProps = Pick<
  TimelineProps,
  "pendingApprovals" | "respondingRequestIds" | "onRespondToApproval" | "turnItemSource"
>;

const QUIET = { reportFailure: false } as const;
const NONE: ReadonlyArray<FwaiLocalExecCard> = [];
const NO_CARDS = Atom.make(AsyncResult.success(NONE));

/** A thread's cards, from the one subscription every local command view shares. */
function useFwaiLocalExecCards(
  threadRef: ScopedThreadRef | null,
): ReadonlyArray<FwaiLocalExecCard> {
  const result = useAtomValue(
    threadRef === null
      ? NO_CARDS
      : fwaiLocalExec.cards({
          environmentId: threadRef.environmentId,
          input: { threadId: threadRef.threadId },
        }),
  );
  return AsyncResult.isSuccess(result) ? result.value : NONE;
}

/** The card behind a timeline row, when the row is a `run_on_local` call. */
export function useFwaiLocalExecRowCard(
  threadRef: ScopedThreadRef | null,
  itemId: TurnItemId,
): FwaiLocalExecCard | undefined {
  const rows = useTimelineVisibleTurnItems(threadRef);
  const cards = useFwaiLocalExecCards(threadRef);
  return linkFwaiLocalExecItems(rows, cards).get(itemId);
}

/**
 * The timeline's rows and the props that carry local commands' approvals and output. A thread
 * without local commands gets its rows and no props back.
 */
export function useFwaiLocalExecTimeline(
  threadRef: ScopedThreadRef | null,
  rows: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
  timeline: ApprovalProps,
): {
  readonly visibleTurnItems: ReadonlyArray<OrchestrationV2ProjectedTurnItem>;
  readonly timelineProps: Partial<ApprovalProps>;
} {
  const local = useLocalExecTimeline(threadRef, rows, timeline);
  // Confirm cards join the same approvals, after local commands'.
  const confirm = useFwaiConfirmCardTimeline(threadRef, { ...timeline, ...local.timelineProps });
  return {
    visibleTurnItems: local.visibleTurnItems,
    timelineProps: { ...local.timelineProps, ...confirm },
  };
}

function useLocalExecTimeline(
  threadRef: ScopedThreadRef | null,
  rows: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
  timeline: ApprovalProps,
): {
  readonly visibleTurnItems: ReadonlyArray<OrchestrationV2ProjectedTurnItem>;
  readonly timelineProps: Partial<ApprovalProps>;
} {
  const m = useMessages();
  const environmentLabel = useFwaiEnvironmentLabel();
  const cards = useFwaiLocalExecCards(threadRef);
  const decide = useAtomCommand(fwaiLocalExec.decide, QUIET);
  const [responding, setResponding] = useState<ReadonlyArray<RuntimeRequestId>>([]);
  const serverConfigs = useServerConfigs();
  const visibleTurnItems = applyFwaiLocalExecTurnItems(rows, cards, m);
  if (threadRef === null || cards.length === 0) return { visibleTurnItems, timelineProps: {} };
  const { environmentId } = threadRef;
  const streamsOutput =
    serverConfigs.get(environmentId)?.environment.capabilities.commandOutputStreaming === true;
  const links = linkFwaiLocalExecItems(rows, cards);
  const waiting = cards
    .filter((card) => card.status === "awaiting-approval")
    .map((card) => fwaiLocalExecPendingApproval(card, m, environmentLabel));
  const respond = timeline.onRespondToApproval;
  const onRespondToApproval =
    respond === undefined
      ? undefined
      : async (requestId: RuntimeRequestId, decision: ProviderApprovalDecision) => {
          const executionId = fwaiLocalExecutionIdOf(requestId);
          if (executionId === null) return respond(requestId, decision);
          setResponding((ids) => [...ids, requestId]);
          const approve = decision === "accept" || decision === "acceptForSession";
          const result = await decide({
            environmentId,
            input: { executionId, decision: approve ? "approve" : "deny" },
          });
          setResponding((ids) => ids.filter((id) => id !== requestId));
          return result;
        };
  const turnItemSource: TurnItemSource | undefined =
    links.size > 0 && streamsOutput && timeline.turnItemSource === undefined
      ? {
          detail: (input) => orchestrationEnvironment.turnItem({ environmentId, input }),
          commandOutput: (target) => {
            const card = links.get(target.itemId);
            return card === undefined
              ? orchestrationEnvironment.v2.commandOutput({ environmentId, input: target })
              : fwaiLocalExec.commandOutput({
                  environmentId,
                  threadId: target.threadId,
                  executionId: card.executionId,
                  notes: fwaiLocalExecNotes(card, m),
                });
          },
        }
      : timeline.turnItemSource;
  return {
    visibleTurnItems,
    timelineProps: {
      pendingApprovals: [...(timeline.pendingApprovals ?? []), ...waiting],
      respondingRequestIds: [...(timeline.respondingRequestIds ?? []), ...responding],
      onRespondToApproval,
      turnItemSource,
    },
  };
}
