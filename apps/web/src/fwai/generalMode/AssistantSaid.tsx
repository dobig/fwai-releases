// fwai: what the personal assistant says in its own thread in general mode: a greeting, and each
// colleague's request with the reply it drafted (dobig/fwai_code#831).
import {
  agentRequestAwaitsOwner,
  agentRequestWithdrawing,
  type AgentProposedAction,
  type AgentRequest,
  type ThreadId,
} from "@t3tools/contracts";
import { proposedTask } from "@t3tools/client-runtime/sharing/personal-agent";
import { T, Var, useGT, useMessages } from "gt-react";
import { type ReactNode, useState } from "react";
import { create } from "zustand";

import { useAgentApproval } from "../../components/personalAgent/useAgentApproval";
import { useColleagueName } from "../../components/sharing/colleagues";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../../components/ui/select";
import { Textarea } from "../../components/ui/textarea";
import { useFwaiAccount } from "../../fwaiAccount/useFwaiAccount";
import { knownCopy } from "../knownCopy";
import { AgentFace } from "../agentFigure/AgentMessageFace";
import { useNamedProjects } from "./assistantProject";
import { useProjects } from "../../state/entities";
import { agentActionCopy, proposalSummaryCopy } from "./assistantCopy";
import type { AssistantSaidRow } from "./assistantTimeline";

interface Edits {
  readonly mode: "read" | "edit" | "forward";
  readonly text: string;
  readonly task: string | null;
  readonly targetThreadId: ThreadId | null;
  readonly forwardTo: string;
  readonly question: string;
}

/** Edits outlive their row, which the timeline unmounts when it scrolls away. */
const useEditsStore = create<{ readonly byKey: Readonly<Record<string, Edits>> }>(() => ({
  byKey: {},
}));

function useEdits(request: AgentRequest) {
  // A new proposal starts from its own draft, except that the first one keeps what the owner was
  // already writing without it.
  const undrafted = `${request.id}:`;
  const key = `${undrafted}${request.proposal?.proposedAt ?? ""}`;
  const stored = useEditsStore((state) => state.byKey[key]);
  const early = useEditsStore((state) => state.byKey[undrafted]);
  const started =
    request.decision === null &&
    early !== undefined &&
    (early.mode === "forward" || early.text.trim() !== "");
  const edits: Edits = stored ?? {
    mode: started ? (early.mode === "forward" ? "forward" : "edit") : "read",
    text: started && early.text.trim() !== "" ? early.text : (request.proposal?.draft ?? ""),
    task: proposedTask(request),
    targetThreadId: null,
    forwardTo: started ? early.forwardTo : "",
    question: started ? early.question : request.body,
  };
  const change = (patch: Partial<Edits>) =>
    useEditsStore.setState((state) => ({
      byKey: { ...state.byKey, [key]: { ...(state.byKey[key] ?? edits), ...patch } },
    }));
  return [edits, change] as const;
}

export function AssistantSaid({ row }: { readonly row: AssistantSaidRow }) {
  return (
    <>
      <AgentFace />
      {row.request === null ? <Greeting /> : <AssistantRequestMessage request={row.request} />}
    </>
  );
}

function Message({ children }: { readonly children: ReactNode }) {
  return <div className="flex flex-col gap-2 px-1 text-sm leading-relaxed">{children}</div>;
}

function Greeting() {
  const account = useFwaiAccount();
  return (
    <Message>
      <p>
        {account.status === "signedIn" ? (
          <T>
            Hi <Var>{account.user.username}</Var>, what can I do for you?
          </T>
        ) : (
          <T>Hi, what can I do for you?</T>
        )}
      </p>
      <p>
        <T>I can do tasks for you, and draft replies when colleagues ask you something.</T>
      </p>
    </Message>
  );
}

export function AssistantRequestMessage({ request }: { readonly request: AgentRequest }) {
  const m = useMessages();
  const name = useColleagueName(request.from.accountId);
  // A withdrawal waiting for the computer leaves nothing to decide.
  const waiting = agentRequestAwaitsOwner(request) && !agentRequestWithdrawing(request);
  const summary = proposalSummaryCopy(request, m);
  return (
    <Message>
      <p className="whitespace-pre-wrap wrap-anywhere">
        {request.forwardedFrom === null ? (
          <T>
            <Var>{name}</Var> asked: <Var>{request.body}</Var>
          </T>
        ) : (
          <T>
            <Var>{name}</Var> forwarded you a question: <Var>{request.body}</Var>
          </T>
        )}
      </p>
      {summary === null ? null : <p className="whitespace-pre-wrap wrap-anywhere">{summary}</p>}
      {waiting ? (
        <Decision request={request} name={name} />
      ) : (
        <>
          {request.reply ? <Quote>{request.reply.text}</Quote> : null}
          <p className="text-muted-foreground text-xs">
            <Outcome request={request} name={name} />
          </p>
        </>
      )}
    </Message>
  );
}

function Quote({ children }: { readonly children: ReactNode }) {
  return (
    <blockquote className="whitespace-pre-wrap wrap-anywhere border-l-2 pl-3 text-muted-foreground">
      {children}
    </blockquote>
  );
}

function Outcome({ request, name }: { readonly request: AgentRequest; readonly name: string }) {
  switch (agentRequestWithdrawing(request) ? "cancelled" : request.status) {
    case "replied":
      return (
        <T>
          Sent to <Var>{name}</Var>.
        </T>
      );
    case "rejected":
      return <T>Not answered.</T>;
    case "forwarded":
      return <T>Forwarded.</T>;
    case "expired":
      return <T>Expired without an answer.</T>;
    case "cancelled":
      return (
        <T>
          <Var>{name}</Var> withdrew this.
        </T>
      );
    case "pending":
    case "accepted":
      return <T>Approved. I'm working on it.</T>;
  }
}

function Decision({ request, name }: { readonly request: AgentRequest; readonly name: string }) {
  const gt = useGT();
  const m = useMessages();
  const [edits, change] = useEdits(request);
  const approval = useAgentApproval(request, edits);
  // Focus follows the click only; the timeline mounts this row again as it scrolls by.
  const [forwardClicked, setForwardClicked] = useState(false);
  const { forwardTo, question } = edits;
  const { busy, editsTask, needsTask, proposesAction, showsReply } = approval;
  const proposal = request.proposal;
  const editing = edits.mode === "edit";
  const forwarding = edits.mode === "forward";
  // Nothing was drafted, so the reply is the owner's to write.
  const writesReply =
    showsReply && !forwarding && (editing || (proposal?.draft ?? "").trim() === "");
  const writesTask = editsTask && editing;
  const action = proposal?.action;
  return (
    <>
      {proposal === null ? (
        <p>
          <T>I haven't drafted a reply yet. You can answer yourself.</T>
        </p>
      ) : null}
      {approval.afterWork ? (
        <p>
          <T>The work you approved is done.</T>
        </p>
      ) : null}
      {proposal !== null && proposal.suspicious.length > 0 ? (
        <div role="alert" className="rounded-md border border-warning/40 bg-warning/8 p-2">
          <p className="font-medium">
            <T>This request contains suspicious instructions. I did not follow them:</T>
          </p>
          <List items={proposal.suspicious.map((item) => knownCopy(item, m))} />
        </div>
      ) : null}
      {approval.asksToHandle ? (
        <p>
          <T>
            I haven't started on this. Shall I handle it? I'll keep to what your settings allow.
          </T>
        </p>
      ) : proposesAction && action !== undefined ? (
        <>
          <p>
            <T>
              I'd like to do this: <Var>{m(agentActionCopy(action))}</Var>
            </T>
          </p>
          {action.kind === "grant_access" ? <Needs needs={action.needs} /> : null}
          {action.kind === "send_to_thread" && approval.targets.length > 0 ? (
            <TargetThread
              targets={approval.targets}
              value={edits.targetThreadId ?? action.threadId}
              onChange={(targetThreadId) => change({ targetThreadId })}
            />
          ) : null}
        </>
      ) : null}
      {writesTask ? (
        <Textarea
          aria-label={gt`Task`}
          value={edits.task ?? ""}
          onChange={(event) => change({ task: event.target.value })}
        />
      ) : editsTask && edits.task?.trim() ? (
        <Quote>{edits.task}</Quote>
      ) : null}
      {showsReply && !writesReply && !forwarding ? (
        <>
          <p>
            <T>I'd reply:</T>
          </p>
          <Quote>{edits.text}</Quote>
        </>
      ) : null}
      {writesReply ? (
        <Textarea
          aria-label={gt`Your reply to ${{ name }}`}
          value={edits.text}
          onChange={(event) => change({ text: event.target.value })}
        />
      ) : null}
      {!forwarding && proposal !== null && proposal.disclosure.length > 0 ? (
        <div className="text-muted-foreground text-xs">
          <p>
            <T>This tells them:</T>
          </p>
          <List items={proposal.disclosure} />
        </div>
      ) : null}
      {forwarding ? (
        <form
          className="flex flex-col gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (forwardTo.trim() === "" || question.trim() === "") return;
            void approval.forward(forwardTo, question);
          }}
        >
          <Textarea
            aria-label={gt`Question to forward`}
            value={question}
            onChange={(event) => change({ question: event.target.value })}
          />
          <div className="flex flex-wrap items-center gap-2">
            <div className="w-56">
              <Input
                autoFocus={forwardClicked}
                aria-label={gt`Colleague's username`}
                placeholder={gt`Colleague's username`}
                value={forwardTo}
                onChange={(event) => change({ forwardTo: event.target.value })}
              />
            </div>
            <Button
              size="sm"
              type="submit"
              disabled={busy || forwardTo.trim() === "" || question.trim() === ""}
            >
              <T>Forward</T>
            </Button>
            <Button size="sm" variant="ghost" onClick={() => change({ mode: "read" })}>
              <T>Cancel</T>
            </Button>
          </div>
        </form>
      ) : (
        <div className="flex flex-wrap gap-2">
          <Button size="sm" disabled={!approval.canAccept} onClick={() => void approval.accept()}>
            {approval.asksAccess ? gt`Allow` : proposesAction ? gt`Approve` : gt`Send reply`}
          </Button>
          {proposesAction && showsReply ? (
            <Button
              size="sm"
              variant="outline"
              disabled={!approval.canAnswer}
              onClick={() => void approval.answer()}
            >
              <T>Only send the reply</T>
            </Button>
          ) : null}
          {!editing && ((showsReply && !writesReply) || editsTask || needsTask) ? (
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => change({ mode: "edit" })}
            >
              {gt({ context: "verb, changes the drafted reply" })`Edit`}
            </Button>
          ) : null}
          <Button
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={() => {
              setForwardClicked(true);
              change({ mode: "forward" });
            }}
          >
            <T>Forward to someone else</T>
          </Button>
          <Button
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={() => void approval.reject("")}
          >
            <T>Don't reply</T>
          </Button>
        </div>
      )}
    </>
  );
}

function List({ items }: { readonly items: ReadonlyArray<string> }) {
  return (
    <ul className="list-disc pl-5">
      {items.map((item) => (
        <li key={item} className="wrap-anywhere">
          {item}
        </li>
      ))}
    </ul>
  );
}

function Needs({
  needs,
}: {
  readonly needs: Extract<AgentProposedAction, { kind: "grant_access" }>["needs"];
}) {
  const titles = new Map(
    useNamedProjects(useProjects()).map((project) => [project.id, project.title]),
  );
  return (
    <ul className="list-disc pl-5">
      {needs.map((need) => (
        <li key={`${need.kind}:${need.projectId}`}>
          {need.kind === "read_folder" ? (
            <T>
              Read the files of <Var>{titles.get(need.projectId) ?? need.projectId}</Var>
            </T>
          ) : (
            <T>
              Read the chats of <Var>{titles.get(need.projectId) ?? need.projectId}</Var>
            </T>
          )}
        </li>
      ))}
    </ul>
  );
}

function TargetThread(props: {
  readonly targets: ReadonlyArray<{ readonly id: ThreadId; readonly title: string }>;
  readonly value: ThreadId;
  readonly onChange: (next: ThreadId) => void;
}) {
  const gt = useGT();
  return (
    <Select
      value={props.value}
      onValueChange={(value) => {
        if (value !== null) props.onChange(value);
      }}
    >
      <SelectTrigger aria-label={gt`Chat to send the work to`} className="w-64" size="sm">
        <SelectValue>
          {props.targets.find((thread) => thread.id === props.value)?.title ?? gt`Chat`}
        </SelectValue>
      </SelectTrigger>
      <SelectPopup>
        {props.targets.map((thread) => (
          <SelectItem key={thread.id} value={thread.id}>
            {thread.title || gt`Untitled chat`}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}
