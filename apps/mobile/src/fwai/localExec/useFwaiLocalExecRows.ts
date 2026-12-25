// fwai: `run_on_local` in a phone's thread feed. Each call reads as an ordinary command row; its
// card comes from the one cards subscription every local command view shares.
import { useAtomValue } from "@effect/atom-react";
import {
  applyFwaiLocalExecTurnItems,
  fwaiLocalExecNotes,
  linkFwaiLocalExecItems,
} from "@t3tools/client-runtime/state/fwai-local-exec";
import type {
  EnvironmentId,
  FwaiLocalExecCard,
  OrchestrationV2ProjectedTurnItem,
  ScopedThreadRef,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { useMessages } from "gt-react-native";

import { environmentThreadDetails } from "../../state/threads";
import { fwaiLocalExec } from "./localExecState";

const NONE: ReadonlyArray<FwaiLocalExecCard> = [];
const NO_CARDS = Atom.make(AsyncResult.success(NONE));

export function useFwaiLocalExecCards(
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

/** The thread's rows with each `run_on_local` call read as its command. */
export function useFwaiLocalExecTurnItems(
  threadRef: ScopedThreadRef | null,
  rows: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
): ReadonlyArray<OrchestrationV2ProjectedTurnItem> {
  const m = useMessages();
  return applyFwaiLocalExecTurnItems(rows, useFwaiLocalExecCards(threadRef), m);
}

/** The card behind a feed row, when the row is a `run_on_local` call. */
export function useFwaiLocalExecRowCard(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  itemId: TurnItemId,
): FwaiLocalExecCard | undefined {
  const threadRef = { environmentId, threadId };
  const rows = useAtomValue(environmentThreadDetails.visibleTurnItemsAtom(threadRef));
  const cards = useFwaiLocalExecCards(threadRef);
  return linkFwaiLocalExecItems(rows, cards).get(itemId);
}

/** A local command's output when its row opens; null for every other command. */
export function useFwaiLocalExecCommandOutput(target: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly itemId: TurnItemId;
}) {
  const m = useMessages();
  const card = useFwaiLocalExecRowCard(target.environmentId, target.threadId, target.itemId);
  return card === undefined
    ? null
    : fwaiLocalExec.commandOutput({
        environmentId: target.environmentId,
        threadId: target.threadId,
        executionId: card.executionId,
        notes: fwaiLocalExecNotes(card, m),
      });
}
