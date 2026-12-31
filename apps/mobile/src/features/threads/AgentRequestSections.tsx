import { useAtomValue } from "@effect/atom-react";
import {
  AGENT_WAIT_SHOWN_AFTER_MS,
  acceptDecision,
  actionLabel,
  agentRequestCancellable,
  agentRequestWaitKey,
  findOrganizationMember,
  proposedTask,
  requestsForApproval,
  requesterStatusLabel,
  withSendTarget,
} from "@t3tools/client-runtime/sharing/personal-agent";
import {
  personalAgentRequestThreadId,
  withoutPersonalAgentThreads,
} from "@t3tools/client-runtime/fwai/personal-agent-threads";
import {
  type AgentDecision,
  type AgentRequest,
  agentRequestWithdrawing,
  asksToHandleRequest,
  type ThreadId,
} from "@t3tools/contracts";
import { useState } from "react";
import { Pressable, TextInput, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { Menu } from "../../components/ui/Menu";
import { useProjects, useThreadShells } from "../../state/entities";
import { personalAgent } from "../../state/personalAgent";
import { useAtomCommand } from "../../state/use-atom-command";
import { useColleagueName, useOrganizationDirectory } from "../cloud/fwaiAccount";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import { FwaiDecisionCard, FwaiDecisionTitle } from "../../fwai/decisionCard/FwaiDecisionCard";
import { useHeldFor } from "../../fwai/personalAgent/useHeldFor";
import { alertAgentOperationFailure } from "../personalAgent/agentOperationAlert";

const INPUT_CLASS_NAME =
  "max-h-48 min-h-20 rounded-xl bg-subtle p-3 font-sans text-sm text-foreground";

/**
 * One request to approve. What it shows comes from the relay, so it works while the agent's
 * environment is offline; the agent's draft, if any, is only a starting point.
 */
export function AgentApprovalCard(props: { readonly request: AgentRequest }) {
  const { request } = props;
  const from = useColleagueName(request.from.accountId);
  const decideCommand = useAtomCommand(personalAgent.decide, { reportFailure: false });
  const agent = useAtomValue(personalAgent.stateValueAtom).agent;
  const selectDetail = useSelectWorkspaceDetail();
  const directory = useOrganizationDirectory();
  const projectTitles = new Map(useProjects().map((project) => [project.id, project.title]));
  const proposal = request.proposal;
  const [text, setText] = useState(proposal?.draft ?? "");
  const [task, setTask] = useState(() => proposedTask(request));
  const [targetThreadId, setTargetThreadId] = useState<ThreadId | null>(null);
  const [recording, setRecording] = useState(false);
  // A decision from any device waits for the computer that handles the request.
  const busy = recording || request.submitted !== undefined;
  const waited = useHeldFor(agentRequestWaitKey(request), AGENT_WAIT_SHOWN_AFTER_MS);

  const send = async (decision: AgentDecision) => {
    setRecording(true);
    const result = await decideCommand({ requestId: request.id, decision });
    setRecording(false);
    await alertAgentOperationFailure(result, "Could not record your decision");
  };
  const reject = () =>
    Dialog.prompt({
      title: "Decline the request",
      message: `${from} sees your reason.`,
      placeholder: "Reason (optional)",
      initialValue: "",
      confirmText: "Decline",
      onConfirm: (reason) =>
        void send({
          decision: "reject",
          ...(reason.trim() === "" ? {} : { reason: reason.trim() }),
        }),
    });
  const forward = () =>
    Dialog.prompt({
      title: "Forward the request",
      message: "Your text goes to them in place of the request as written.",
      placeholder: "Colleague's username",
      initialValue: "",
      confirmText: "Forward",
      onConfirm: (username) => {
        if (directory === null || username.trim() === "") return;
        void findOrganizationMember(directory, username).then((member) => {
          if (member === undefined) {
            Dialog.alert(`No one named "${username.trim()}" in your organization`);
            return;
          }
          void send({
            decision: "forward",
            toAccountId: member.user_id,
            text: text.trim() || request.body,
          });
        });
      },
    });

  const afterWork =
    request.status === "accepted" && request.decision?.action.kind !== "grant_access";
  const asksAccess = !afterWork && proposal?.action.kind === "grant_access";
  /** The computer asks, before the agent has read anything. */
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
  return (
    <FwaiDecisionCard>
      <FwaiDecisionTitle
        kind={asksAccess ? "permission" : "approval"}
        {...(request.from.threadTitle ? { aside: `From “${request.from.threadTitle}”` } : {})}
      >
        {request.forwardedFrom === null ? `From ${from}` : `From ${from} (forwarded)`}
      </FwaiDecisionTitle>
      <Text className="text-sm text-foreground" numberOfLines={6}>
        {request.body}
      </Text>
      {agentRequestWithdrawing(request) ? (
        <Text className="text-xs text-foreground-muted">Withdrawn by the sender</Text>
      ) : request.submitted !== undefined ? (
        <Text className="text-xs text-foreground-muted">
          {waited ? "Submitted, waiting for your computer" : "Submitted"}
        </Text>
      ) : request.commandError !== undefined ? (
        <Text className="text-xs text-danger">{request.commandError}</Text>
      ) : null}
      {proposal === null ? (
        <Text className="text-xs text-foreground-muted">
          Your agent has not prepared a proposal yet. You can still answer or decline it.
        </Text>
      ) : asksToHandle ? (
        <>
          <Text className="text-sm text-foreground-muted">
            fwai Bot has not started on this. If you allow it, it handles the request within your
            settings.
          </Text>
          <SuspiciousItems items={proposal.suspicious} />
        </>
      ) : (
        <>
          <Text className="text-sm text-foreground-muted">{proposal.summary}</Text>
          <Text className="text-xs text-foreground-muted">
            {afterWork
              ? "The approved work finished. Proposed answer:"
              : `Proposed: ${actionLabel(proposal.action)}`}
          </Text>
          {asksAccess && proposal.action.kind === "grant_access"
            ? proposal.action.needs.map((need) => (
                <Text key={`${need.kind}:${need.projectId}`} className="text-xs text-foreground">
                  • {need.kind === "read_folder" ? "Read the folder of " : "Read the threads of "}
                  {projectTitles.get(need.projectId) ?? need.projectId}
                </Text>
              ))
            : null}
          <SuspiciousItems items={proposal.suspicious} />
          <View className="gap-0.5">
            <Text className="text-xs font-t3-medium text-foreground-muted">
              The reply would disclose
            </Text>
            {proposal.disclosure.length === 0 ? (
              <Text className="text-xs text-foreground-muted">Nothing beyond the reply text.</Text>
            ) : (
              proposal.disclosure.map((item) => (
                <Text key={item} className="text-xs text-foreground-muted">
                  • {item}
                </Text>
              ))
            )}
          </View>
        </>
      )}
      {!afterWork && proposal?.action.kind === "send_to_thread" ? (
        <SendTargetRow
          proposedThreadId={proposal.action.threadId}
          threadId={targetThreadId}
          onChange={setTargetThreadId}
        />
      ) : null}
      {editsTask ? (
        <TextInput
          accessibilityLabel="Task for the thread"
          placeholder={
            needsTask ? "What that thread's agent should do" : "Leave empty to only open the thread"
          }
          value={task}
          onChangeText={setTask}
          multiline
          textAlignVertical="top"
          className={INPUT_CLASS_NAME}
        />
      ) : null}
      {showsReply ? (
        <TextInput
          accessibilityLabel="Reply to your colleague"
          placeholder="What to send. Only this text leaves, never the request as written."
          value={text}
          onChangeText={setText}
          multiline
          textAlignVertical="top"
          className={INPUT_CLASS_NAME}
        />
      ) : null}
      <View className="flex-row flex-wrap gap-2">
        <Button
          label={
            asksToHandle
              ? "Allow"
              : asksAccess
                ? "Grant access"
                : proposesAction
                  ? `Accept: ${actionLabel(proposal.action)}`
                  : "Send answer"
          }
          tone="primary"
          loading={recording}
          disabled={
            busy ||
            (needsTask && !hasTask) ||
            (!proposesAction && !asksAccess && text.trim() === "")
          }
          onPress={() =>
            void send(
              withSendTarget(
                acceptDecision(request, text.trim(), editsTask ? task : undefined),
                targetThreadId,
              ),
            )
          }
        />
        {proposesAction && showsReply ? (
          <Button
            label="Send as answer"
            tone="secondary"
            disabled={busy || text.trim() === ""}
            onPress={() =>
              void send({ decision: "accept", action: { kind: "answer" }, text: text.trim() })
            }
          />
        ) : null}
        <Button label="Forward…" tone="secondary" disabled={busy} onPress={forward} />
        <Button label="Decline…" tone="secondary" disabled={busy} onPress={reject} />
        {agent === null || asksToHandle ? null : (
          <Button
            label="How your agent handled it"
            tone="text"
            onPress={() =>
              selectDetail({
                name: "Thread",
                params: {
                  environmentId: String(agent.environmentId),
                  threadId: String(personalAgentRequestThreadId(request.id)),
                },
              })
            }
          />
        )}
      </View>
    </FwaiDecisionCard>
  );
}

/**
 * Live threads in the proposed thread's project, on the agent's environment, when this client is
 * connected to it. Elsewhere (the environment offline) the proposed thread stands.
 */
function SendTargetRow(props: {
  readonly proposedThreadId: ThreadId;
  readonly threadId: ThreadId | null;
  readonly onChange: (threadId: ThreadId) => void;
}) {
  const agent = useAtomValue(personalAgent.stateValueAtom).agent;
  const threads = withoutPersonalAgentThreads(useThreadShells());
  const local = threads.filter(
    (thread) =>
      thread.environmentId === agent?.environmentId &&
      thread.archivedAt === null &&
      thread.id !== agent.threadId,
  );
  const projectId = local.find((thread) => thread.id === props.proposedThreadId)?.projectId;
  const targets = projectId === undefined ? [] : local.filter((t) => t.projectId === projectId);
  if (targets.length < 2) return null;
  const selected = props.threadId ?? props.proposedThreadId;
  const title = targets.find((thread) => thread.id === selected)?.title || "Untitled thread";
  return (
    <Menu
      actions={targets.map((thread) => ({
        id: thread.id,
        title: thread.title || "Untitled thread",
        state: thread.id === selected ? ("on" as const) : undefined,
      }))}
      onPressAction={({ nativeEvent }) => {
        const target = targets.find((thread) => thread.id === nativeEvent.event);
        if (target) props.onChange(target.id);
      }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Send to ${title}`}
        className="flex-row items-center gap-2 rounded-xl bg-subtle px-3 py-2 active:opacity-70"
      >
        <Text className="text-sm text-foreground-muted">Send to</Text>
        <Text className="min-w-0 flex-1 text-sm text-foreground" numberOfLines={1}>
          {title}
        </Text>
        <SymbolView
          name="chevron.down"
          size={14}
          tintColorClassName="accent-chevron"
          type="monochrome"
        />
      </Pressable>
    </Menu>
  );
}

/** Requests waiting for the signed-in person's decision, as a column of cards. */
export function AgentApprovalList(props: { readonly emptyText?: string }) {
  const awaiting = requestsForApproval(useAtomValue(personalAgent.stateValueAtom).inbox);
  if (awaiting.length === 0) {
    return props.emptyText === undefined ? null : (
      <Text className="px-2 text-sm text-foreground-muted">{props.emptyText}</Text>
    );
  }
  return (
    <View className="gap-3">
      {awaiting.map((request) => (
        <AgentApprovalCard key={`${request.id}:${request.updatedAt}`} request={request} />
      ))}
    </View>
  );
}

export function SentRequestCard(props: {
  readonly request: AgentRequest;
  readonly whole?: boolean;
}) {
  const { request } = props;
  const to = useColleagueName(request.toAccountId);
  const waited = useHeldFor(agentRequestWaitKey(request), AGENT_WAIT_SHOWN_AFTER_MS);
  const cancel = useAtomCommand(personalAgent.cancel, { reportFailure: false });
  const onCancel = () =>
    Dialog.confirm({
      title: "Cancel the request?",
      confirmText: "Cancel request",
      cancelText: "Keep",
      destructive: true,
      onConfirm: () =>
        void cancel(request.id).then((result) =>
          alertAgentOperationFailure(result, "Could not cancel"),
        ),
    });
  return (
    <View className="gap-1 rounded-2xl border border-border bg-card p-3">
      <Text className="font-t3-medium text-sm text-foreground">
        Asked {to}'s agent · {requesterStatusLabel(request, waited)}
      </Text>
      <Text
        className="text-xs text-foreground-muted"
        {...(props.whole ? {} : { numberOfLines: 2 })}
      >
        {request.body}
      </Text>
      {request.reply ? (
        <Text
          selectable={props.whole === true}
          className="text-sm text-foreground"
          {...(props.whole ? {} : { numberOfLines: 8 })}
        >
          {request.reply.text}
        </Text>
      ) : null}
      {request.status === "rejected" && request.decision?.reason ? (
        <Text className="text-xs text-foreground-muted">{request.decision.reason}</Text>
      ) : null}
      {agentRequestCancellable(request) ? (
        <Button label="Cancel request" tone="text" onPress={onCancel} />
      ) : null}
    </View>
  );
}

/** Everything this person asked colleagues, newest first, whatever thread asked. */
export function SentRequestList() {
  const { outbox } = useAtomValue(personalAgent.stateValueAtom);
  if (outbox.length === 0) {
    return <Text className="px-2 text-sm text-foreground-muted">Nothing sent yet.</Text>;
  }
  return (
    <View className="gap-3">
      {[...outbox]
        .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
        .map((request) => (
          <SentRequestCard key={request.id} request={request} whole />
        ))}
    </View>
  );
}

function SuspiciousItems({ items }: { readonly items: ReadonlyArray<string> }) {
  if (items.length === 0) return null;
  return (
    <View className="gap-1 rounded-xl bg-danger/10 p-3">
      <Text className="font-t3-medium text-sm text-danger">
        Suspicious instructions, not followed
      </Text>
      {items.map((flag) => (
        <Text key={flag} className="text-xs text-danger">
          • {flag}
        </Text>
      ))}
    </View>
  );
}
