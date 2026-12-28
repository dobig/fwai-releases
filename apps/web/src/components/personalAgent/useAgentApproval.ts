import { useAtomValue } from "@effect/atom-react";
import {
  acceptDecision,
  findOrganizationMember,
  withSendTarget,
} from "@t3tools/client-runtime/sharing/personal-agent";
import {
  type AgentDecision,
  type AgentProposedAction,
  type AgentRequest,
  asksToHandleRequest,
  type ThreadId,
} from "@t3tools/contracts";
import { msg, useMessages } from "gt-react";
import { useRef, useState } from "react";

import { shownThreadTitle } from "~/fwai/storedNames";
import { useQuietThreadShells } from "~/state/entities";
import { personalAgent } from "~/state/personalAgent";
import { useAtomCommand } from "~/state/use-atom-command";
import { useOrganizationDirectory } from "../sharing/colleagues";
import { toastManager } from "../ui/toast";
import { toastAgentOperationFailure } from "./agentOperationToast";

/**
 * What the owner may decide on one request, with the text, task and thread they chose. The approval
 * card and the assistant's messages both decide through this.
 */
export function useAgentApproval(
  request: AgentRequest,
  edits: {
    readonly text: string;
    readonly task: string | null;
    readonly targetThreadId: ThreadId | null;
  },
) {
  const m = useMessages();
  const decide = useAtomCommand(personalAgent.decide, { reportFailure: false });
  const directory = useOrganizationDirectory();
  const [recording, setRecording] = useState(false);
  // A decision from any device waits for the computer that handles the request: nothing more until then.
  const busy = recording || request.submitted !== undefined;
  const deciding = useRef(false);
  const proposal = request.proposal;
  const targets = useSendTargets(proposal?.action ?? null);
  const { task, targetThreadId } = edits;
  const text = edits.text.trim();

  const afterWork =
    request.status === "accepted" && request.decision?.action.kind !== "grant_access";
  const asksAccess = !afterWork && proposal?.action.kind === "grant_access";
  /** The environment asks, before the agent has read anything. */
  const asksToHandle = !afterWork && asksToHandleRequest(proposal?.action);
  // Approving does what the agent proposed only for real actions; answer and decline send text.
  const proposesAction =
    !afterWork &&
    proposal !== null &&
    proposal.action.kind !== "answer" &&
    proposal.action.kind !== "decline";
  // A send or start hands a task to a thread's agent; the colleague hears back after the work.
  const editsTask = proposesAction && task !== null;
  const needsTask = editsTask && proposal?.action.kind === "send_to_thread";
  const hasTask = editsTask && task.trim() !== "";
  const showsReply = !asksAccess && !hasTask && !needsTask;

  /** One decision at a time, from the click until the relay has it. */
  const once = async (work: () => Promise<void>) => {
    if (deciding.current) return;
    deciding.current = true;
    setRecording(true);
    await work();
    deciding.current = false;
    setRecording(false);
  };

  const record = async (decision: AgentDecision, done: string) => {
    const result = await decide({ requestId: request.id, decision });
    if (result._tag === "Success") {
      toastManager.add({ type: "success", title: done });
      return;
    }
    toastAgentOperationFailure(result, m, {
      title: m(msg("Could not record your decision")),
      fallback: m(msg("Try again.")),
    });
  };

  const send = (decision: AgentDecision, done: string) => once(() => record(decision, done));

  const forwardTo = async (
    organization: NonNullable<typeof directory>,
    username: string,
    question: string,
  ) => {
    const name = username.trim().replace(/^@/u, "");
    const member = await findOrganizationMember(organization, name);
    if (member === undefined) {
      toastManager.add({
        type: "error",
        title: m(msg`No one named "${{ name }}" in your organization`),
      });
      return;
    }
    await record(
      { decision: "forward", toAccountId: member.user_id, text: question.trim() || request.body },
      m(msg`Forwarded to ${{ name: member.username }}`),
    );
  };

  return {
    busy,
    targets,
    afterWork,
    asksAccess,
    asksToHandle,
    proposesAction,
    editsTask,
    needsTask,
    showsReply,
    canAccept:
      !busy && !(needsTask && !hasTask) && (proposesAction || asksAccess || text.length > 0),
    canAnswer: !busy && text.length > 0,
    accept: () =>
      send(
        withSendTarget(acceptDecision(request, text, editsTask ? task : undefined), targetThreadId),
        proposesAction ? m(msg("Accepted")) : m(msg("Answer sent")),
      ),
    /** Sends the text alone, whatever the agent proposed. */
    answer: () =>
      send({ decision: "accept", action: { kind: "answer" }, text }, m(msg("Answer sent"))),
    reject: (reason: string) =>
      send(
        { decision: "reject", ...(reason.trim() ? { reason: reason.trim() } : {}) },
        m(msg("Rejected")),
      ),
    forward: async (username: string, question: string) => {
      if (directory !== null) await once(() => forwardTo(directory, username, question));
    },
  };
}

/**
 * Live threads in the proposed thread's project, on the agent's environment, when this client is
 * connected to it. Elsewhere (a phone, the environment offline) the proposed thread stands.
 */
function useSendTargets(action: AgentProposedAction | null) {
  const agent = useAtomValue(personalAgent.stateValueAtom).agent;
  const threads = useQuietThreadShells();
  const m = useMessages();
  if (action?.kind !== "send_to_thread" || agent === null) return [];
  const local = threads.filter(
    (thread) =>
      thread.environmentId === agent.environmentId &&
      thread.archivedAt === null &&
      thread.id !== agent.threadId,
  );
  const projectId = local.find((thread) => thread.id === action.threadId)?.projectId;
  return projectId === undefined
    ? []
    : local
        .filter((thread) => thread.projectId === projectId)
        .map((thread) => ({ id: thread.id, title: shownThreadTitle(thread.title, m) }));
}
