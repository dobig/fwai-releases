// fwai: what Focus's taps send. Each goes through the command the thread screen uses, or to the dev
// fixture in its place, so Focus answers exactly as opening the thread would.
import {
  createFocusBatchResponder,
  type FocusBatchDecision,
  type FocusBatchTarget,
} from "@t3tools/client-runtime/fwai/focus/focusBatch";
import { focusApprovalAccess } from "@t3tools/client-runtime/fwai/focus/focusApprovals";
import { fwaiLocalExecutionIdOf } from "@t3tools/client-runtime/state/fwai-local-exec";
import {
  type AtomCommandResult,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  CommandId,
  MessageId,
  type ProviderApprovalDecision,
  type RuntimeRequestId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { randomUUID } from "expo-crypto";

import { appAtomRegistry } from "../../state/atom-registry";
import { threadEnvironment } from "../../state/threads";
import { fwaiLocalExec } from "../localExec/localExecState";
import type { FocusModel } from "./focusState";

type Result = AtomCommandResult<unknown, unknown>;

const QUIET = { reportFailure: false } as const;

const commandId = () => CommandId.make(`focus:${randomUUID()}`);

export function focusFailureMessage(result: Result): string | null {
  if (result._tag === "Success") return null;
  const cause = squashAtomCommandFailure(result);
  return cause instanceof Error && cause.message.length > 0 ? cause.message : null;
}

export function focusRespondToApproval(
  model: FocusModel,
  ref: ScopedThreadRef,
  requestId: RuntimeRequestId,
  decision: ProviderApprovalDecision,
): Promise<Result> {
  if (model.fixture) return model.fixture.respondToApproval(ref, requestId, decision);
  const executionId = fwaiLocalExecutionIdOf(requestId);
  if (executionId !== null) {
    const approve = decision === "accept" || decision === "acceptForSession";
    return runAtomCommand(
      appAtomRegistry,
      fwaiLocalExec.decide,
      {
        environmentId: ref.environmentId,
        input: { executionId, decision: approve ? "approve" : "deny" },
      },
      QUIET,
    );
  }
  return runAtomCommand(
    appAtomRegistry,
    threadEnvironment.respondToApproval,
    {
      environmentId: ref.environmentId,
      input: { commandId: commandId(), threadId: ref.threadId, requestId, decision },
    },
    QUIET,
  );
}

export function focusRespondToUserInput(
  model: FocusModel,
  ref: ScopedThreadRef,
  requestId: RuntimeRequestId,
  answers: Readonly<Record<string, string>>,
): Promise<Result> {
  if (model.fixture) return model.fixture.respondToUserInput(ref, requestId, answers);
  return runAtomCommand(
    appAtomRegistry,
    threadEnvironment.respondToUserInput,
    { environmentId: ref.environmentId, input: { threadId: ref.threadId, requestId, answers } },
    QUIET,
  );
}

const batchKey = (target: FocusBatchTarget) =>
  JSON.stringify([target.ref.environmentId, target.ref.threadId, target.requestId]);

/**
 * One per screen: a second tap sees the requests the first is still answering. It keeps why each
 * target's last answer failed, for its card to say.
 */
export function createFocusResponder(model: FocusModel) {
  const failures = new Map<string, Result>();
  const responder = createFocusBatchResponder({
    respond: async (target, decision: FocusBatchDecision) => {
      const result = await focusRespondToApproval(model, target.ref, target.requestId, decision);
      if (result._tag === "Success") failures.delete(batchKey(target));
      else failures.set(batchKey(target), result);
      return result;
    },
    current: (target) => {
      const approval = appAtomRegistry
        .get(model.pendingRequestsAtom(target.ref))
        ?.approvals.find((candidate) => candidate.requestId === target.requestId);
      if (approval === undefined) return null;
      const access = focusApprovalAccess(
        appAtomRegistry.get(model.accessAtom(target.ref)),
        approval.requestId,
      );
      return { approval, access };
    },
  });
  return {
    ...responder,
    failure: (target: FocusBatchTarget) => {
      const result = failures.get(batchKey(target));
      return result === undefined ? null : focusFailureMessage(result);
    },
  };
}

export const newFocusMessageIds = () => {
  const id = commandId();
  return { commandId: id, messageId: MessageId.make(id) };
};
