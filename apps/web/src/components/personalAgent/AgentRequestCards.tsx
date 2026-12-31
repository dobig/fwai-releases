import { useAtomValue } from "@effect/atom-react";
import {
  AGENT_WAIT_SHOWN_AFTER_MS,
  agentRequestCancellable,
  agentRequestWaitKey,
  proposedTask,
  requestsForApproval,
  requestsForThread,
} from "@t3tools/client-runtime/sharing/personal-agent";
import type { AgentRequest, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { T, Var, msg, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { useNamedProjects } from "~/fwai/generalMode/assistantProject";
import { useProjects } from "~/state/entities";
import { knownCopy } from "~/fwai/knownCopy";
import {
  professionalActionCopy,
  receivedRequestStatusCopy,
  sentRequestStatusCopy,
} from "~/fwai/generalMode/assistantCopy";
import { useHeldFor } from "~/fwai/generalMode/useHeldFor";
import { useProfessionalMode } from "~/fwai/generalMode/professionalMode";
import { personalAgent } from "~/state/personalAgent";
import { useAtomCommand } from "~/state/use-atom-command";
import {
  FwaiDecisionCard,
  FwaiDecisionCardActions,
  FwaiDecisionCardBox,
} from "~/fwai/decisionCard/FwaiDecisionCard";
import { Colleague } from "../sharing/colleagues";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import { ChildThreadQuestions } from "./ChildThreadQuestions";
import { useAgentApproval } from "./useAgentApproval";
import { toastAgentOperationFailure } from "./agentOperationToast";

/** Requests waiting for the signed-in person's decision; empty without any. */
export function AgentApprovalList({ emptyText }: { readonly emptyText?: string }) {
  const gt = useGT();
  const state = useAtomValue(personalAgent.stateValueAtom);
  const awaiting = requestsForApproval(state.inbox);
  if (awaiting.length === 0) {
    return emptyText === undefined ? null : (
      <p className="text-muted-foreground text-sm">{emptyText}</p>
    );
  }
  return (
    <ul className="flex flex-col gap-3" aria-label={gt`Requests to your agent`}>
      {awaiting.map((request) => (
        <li key={`${request.id}:${request.updatedAt}`}>
          <AgentApprovalCard request={request} />
        </li>
      ))}
    </ul>
  );
}

/**
 * One request to approve. What it shows comes from the relay, so it works from any device while
 * the agent's environment is offline; the agent's draft, if any, is only a starting point.
 */
export function AgentApprovalCard({ request }: { readonly request: AgentRequest }) {
  const gt = useGT();
  const m = useMessages();
  const proposal = request.proposal;
  const [text, setText] = useState(proposal?.draft ?? "");
  const [task, setTask] = useState(() => proposedTask(request));
  const [targetThreadId, setTargetThreadId] = useState<ThreadId | null>(null);
  const approval = useAgentApproval(request, { text, task, targetThreadId });
  const {
    afterWork,
    asksAccess,
    asksToHandle,
    busy,
    editsTask,
    needsTask,
    proposesAction,
    showsReply,
    targets,
  } = approval;
  const projectTitles = new Map(
    useNamedProjects(useProjects()).map((project) => [project.id, project.title]),
  );
  const [mode, setMode] = useState<"idle" | "reject" | "forward">("idle");
  const [reason, setReason] = useState("");
  const [forwardTo, setForwardTo] = useState("");

  return (
    <FwaiDecisionCard
      kind={asksAccess ? "permission" : "approval"}
      className="gap-2 text-sm"
      title={
        <span className="flex flex-wrap items-center gap-1">
          <Colleague userId={request.from.accountId} />
          <span>
            {request.forwardedFrom === null
              ? gt({ context: "after a colleague's name" })`asks`
              : gt({ context: "after a colleague's name" })`asks (forwarded)`}
          </span>
        </span>
      }
      aside={
        request.from.threadTitle ? (
          <T>
            from “<Var>{request.from.threadTitle}</Var>”
          </T>
        ) : null
      }
    >
      <FwaiDecisionCardBox>
        <p className="whitespace-pre-wrap text-foreground wrap-anywhere select-text">
          {request.body}
        </p>
      </FwaiDecisionCardBox>
      <CommandStatus request={request} />
      {proposal === null ? (
        <p className="text-muted-foreground">
          <T>Your agent has not prepared a proposal yet. You can still answer or decline it.</T>
        </p>
      ) : asksToHandle ? (
        <>
          <p>
            <T>
              fwai Bot has not started on this. If you allow it, it handles the request within your
              settings.
            </T>
          </p>
          <SuspiciousItems items={proposal.suspicious} />
        </>
      ) : (
        <div className="flex flex-col gap-1">
          <p>{knownCopy(proposal.summary, m)}</p>
          <p className="text-muted-foreground">
            {afterWork
              ? gt`The approved work finished. Proposed answer:`
              : gt`Proposed: ${{ action: m(professionalActionCopy(proposal.action)) }}`}
          </p>
          {proposal.action.kind === "grant_access" && !afterWork ? (
            <ul className="list-disc pl-5">
              {proposal.action.needs.map((need) => (
                <li key={`${need.kind}:${need.projectId}`}>
                  {need.kind === "read_folder" ? (
                    <T>
                      Read the folder of{" "}
                      <Var>{projectTitles.get(need.projectId) ?? need.projectId}</Var>
                    </T>
                  ) : (
                    <T>
                      Read the threads of{" "}
                      <Var>{projectTitles.get(need.projectId) ?? need.projectId}</Var>
                    </T>
                  )}
                </li>
              ))}
            </ul>
          ) : null}
          <SuspiciousItems items={proposal.suspicious} />
          <div>
            <p className="font-medium">
              <T>The reply would disclose:</T>
            </p>
            {proposal.disclosure.length === 0 ? (
              <p className="text-muted-foreground">
                <T>Nothing beyond the reply text.</T>
              </p>
            ) : (
              <ul className="list-disc pl-5">
                {proposal.disclosure.map((item) => (
                  <li key={item}>{item}</li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}
      {targets.length > 1 && proposal?.action.kind === "send_to_thread" ? (
        <label className="flex items-center gap-2">
          <span className="text-muted-foreground">
            <T>Send to</T>
          </span>
          <Select
            value={targetThreadId ?? proposal.action.threadId}
            onValueChange={(value) => {
              if (value !== null) setTargetThreadId(value as ThreadId);
            }}
          >
            <SelectTrigger aria-label={gt`Thread to send the work to`} className="w-64" size="sm">
              <SelectValue>
                {targets.find(
                  (thread) =>
                    thread.id ===
                    (targetThreadId ??
                      (proposal.action.kind === "send_to_thread"
                        ? proposal.action.threadId
                        : null)),
                )?.title ?? gt`Thread`}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup>
              {targets.map((thread) => (
                <SelectItem key={thread.id} value={thread.id}>
                  {thread.title || gt`Untitled thread`}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </label>
      ) : null}
      {editsTask ? (
        <Textarea
          aria-label={gt`Task for the thread`}
          value={task ?? ""}
          onChange={(event) => setTask(event.target.value)}
          placeholder={
            needsTask
              ? gt`What that thread's agent should do`
              : gt`Leave empty to only open the thread`
          }
        />
      ) : null}
      {showsReply ? (
        <Textarea
          aria-label={gt`Reply to your colleague`}
          value={text}
          onChange={(event) => setText(event.target.value)}
          placeholder={gt`What to send. Only this text leaves, never the request as written.`}
        />
      ) : null}
      {mode === "reject" ? (
        <div className="flex gap-2">
          <Input
            aria-label={gt`Reason (optional)`}
            value={reason}
            onChange={(event) => setReason(event.target.value)}
            placeholder={gt`Reason (optional)`}
          />
          <Button
            size="sm"
            variant="destructive"
            disabled={busy}
            onClick={() => void approval.reject(reason)}
          >
            <T context="verb, refuses a colleague's request">Decline</T>
          </Button>
        </div>
      ) : null}
      {mode === "forward" ? (
        <div className="flex gap-2">
          <Input
            aria-label={gt`Colleague's username`}
            value={forwardTo}
            onChange={(event) => setForwardTo(event.target.value)}
            placeholder={gt`Colleague's username`}
          />
          <Button
            size="sm"
            disabled={busy || forwardTo.trim() === ""}
            onClick={() => void approval.forward(forwardTo, text)}
          >
            <T>Forward</T>
          </Button>
        </div>
      ) : null}
      <FwaiDecisionCardActions>
        <Button
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={() => setMode(mode === "reject" ? "idle" : "reject")}
        >
          <T>Decline…</T>
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={() => setMode(mode === "forward" ? "idle" : "forward")}
        >
          <T>Forward…</T>
        </Button>
        {proposesAction && showsReply ? (
          <Button
            size="sm"
            variant="outline"
            disabled={!approval.canAnswer}
            onClick={() => void approval.answer()}
          >
            <T>Send as answer</T>
          </Button>
        ) : null}
        <Button size="sm" disabled={!approval.canAccept} onClick={() => void approval.accept()}>
          {asksToHandle
            ? gt({ context: "button, lets fwai Bot handle a colleague's request" })`Allow`
            : asksAccess
              ? gt`Grant access`
              : proposesAction && proposal !== null
                ? gt`Accept: ${{ action: m(professionalActionCopy(proposal.action)) }}`
                : gt`Send answer`}
        </Button>
      </FwaiDecisionCardActions>
    </FwaiDecisionCard>
  );
}

function SuspiciousItems({ items }: { readonly items: ReadonlyArray<string> }) {
  const m = useMessages();
  if (items.length === 0) return null;
  return (
    <div role="alert" className="rounded-md border border-warning/40 bg-warning/8 p-2">
      <p className="font-medium">
        <T>Suspicious instructions in the request (not followed):</T>
      </p>
      <ul className="list-disc pl-5">
        {items.map((item) => (
          <li key={item}>{knownCopy(item, m)}</li>
        ))}
      </ul>
    </div>
  );
}

/** A decision made on another device, waiting for the computer that handles the request. */
function CommandStatus({ request }: { readonly request: AgentRequest }) {
  const m = useMessages();
  const waited = useHeldFor(agentRequestWaitKey(request), AGENT_WAIT_SHOWN_AFTER_MS);
  if (request.submitted !== undefined) {
    return <p className="text-muted-foreground">{m(receivedRequestStatusCopy(request, waited))}</p>;
  }
  if (request.commandError === undefined) return null;
  return (
    <p role="alert" className="text-destructive-foreground">
      {request.commandError}
    </p>
  );
}

function SentStatus({ request }: { readonly request: AgentRequest }) {
  const m = useMessages();
  const waited = useHeldFor(agentRequestWaitKey(request), AGENT_WAIT_SHOWN_AFTER_MS);
  return (
    <span className="text-muted-foreground">· {m(sentRequestStatusCopy(request, waited))}</span>
  );
}

/** What this thread asked other people's agents, with status, reply and Cancel. */
function ThreadAgentRequestCards({
  environmentId,
  threadId,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const m = useMessages();
  const state = useAtomValue(personalAgent.stateValueAtom);
  const cancel = useAtomCommand(personalAgent.cancel, { reportFailure: false });
  const requests = requestsForThread(state.outbox, { environmentId, threadId }).slice(0, 5);
  if (requests.length === 0) return null;
  return (
    <ul
      className="mx-auto flex w-full max-w-3xl flex-col gap-2 px-4 pb-2"
      aria-label={m(msg("Requests to colleagues' agents"))}
    >
      {requests.map((request) => (
        <li key={request.id} className="rounded-lg border p-2 text-sm">
          <div className="flex flex-wrap items-center gap-1">
            <span className="text-muted-foreground">{m(msg("Asked"))}</span>
            <Colleague userId={request.toAccountId} />
            <SentStatus request={request} />
            {agentRequestCancellable(request) ? (
              <Button
                className="ml-auto"
                size="xs"
                variant="ghost"
                onClick={() =>
                  void cancel(request.id).then((result) =>
                    toastAgentOperationFailure(result, m, {
                      title: m(msg("Could not cancel the request")),
                      fallback: m(msg("Try again.")),
                    }),
                  )
                }
              >
                {m(msg("Cancel"))}
              </Button>
            ) : null}
          </div>
          <p className="line-clamp-2 text-muted-foreground">{request.body}</p>
          {request.reply !== null ? (
            <p className="mt-1 whitespace-pre-wrap">{request.reply.text}</p>
          ) : null}
          {request.status === "rejected" && request.decision?.reason ? (
            <p className="mt-1 text-muted-foreground">
              {m(msg`Reason: ${{ reason: request.decision.reason }}`)}
            </p>
          ) : null}
        </li>
      ))}
    </ul>
  );
}

/**
 * Above a thread's composer: the approval cards in the personal agent thread, and the requests
 * any thread sent to colleagues' agents. In general mode the approvals are the agent's messages.
 */
export function ThreadPersonalAgentPanel({
  environmentId,
  threadId,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const professional = useProfessionalMode();
  const agent = useAtomValue(personalAgent.stateValueAtom).agent;
  const isAgentThread = agent?.environmentId === environmentId && agent.threadId === threadId;
  return (
    <>
      <ChildThreadQuestions threadRef={{ environmentId, threadId }} />
      {professional && isAgentThread ? (
        <div className="mx-auto max-h-[50vh] w-full max-w-3xl overflow-y-auto px-4 pb-2">
          <AgentApprovalList />
        </div>
      ) : null}
      <ThreadAgentRequestCards environmentId={environmentId} threadId={threadId} />
    </>
  );
}
