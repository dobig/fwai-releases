// Apart from AgentRequestSections: the questions here open links and so import the layout, whose
// sidebar shows those sections.
import { useAtomValue } from "@effect/atom-react";
import {
  requestsForApproval,
  requestsForThread,
} from "@t3tools/client-runtime/sharing/personal-agent";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { ScrollView, useWindowDimensions, View } from "react-native";

import { useAgentArrivalsSeen } from "../../fwai/agentFigure/agentUnreadSign";
import { TaskAsks } from "../../fwai/botJobs/TaskAsks";
import { personalAgent } from "../../state/personalAgent";
import {
  ChildThreadQuestions,
  type ChildThreadQuestionsHeightStyle,
} from "../personalAgent/ChildThreadQuestions";
import { AgentApprovalList, SentRequestCard } from "./AgentRequestSections";

/**
 * Above a thread's composer: the approval cards in the personal agent's thread, and the requests
 * any thread sent to colleagues' agents, with their status and reply.
 */
export function AgentRequestCards(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly questionsHeightStyle: ChildThreadQuestionsHeightStyle;
  readonly onInputFocusChange: (focused: boolean) => void;
}) {
  const state = useAtomValue(personalAgent.stateValueAtom);
  const { height } = useWindowDimensions();
  const requests = requestsForThread(state.outbox, props).slice(0, 3);
  const isAgentThread =
    state.agent?.environmentId === props.environmentId && state.agent.threadId === props.threadId;
  useAgentArrivalsSeen(isAgentThread);
  const awaiting = isAgentThread ? requestsForApproval(state.inbox).length : 0;
  const questions = (
    <>
      <TaskAsks
        threadRef={props}
        heightStyle={props.questionsHeightStyle}
        onInputFocusChange={props.onInputFocusChange}
      />
      <ChildThreadQuestions
        threadRef={props}
        heightStyle={props.questionsHeightStyle}
        onInputFocusChange={props.onInputFocusChange}
      />
    </>
  );
  if (requests.length === 0 && awaiting === 0) return questions;
  return (
    <>
      {questions}
      {awaiting > 0 ? (
        <ScrollView
          className="shrink-0"
          style={{ maxHeight: height * 0.5 }}
          contentContainerClassName="px-4 pb-3"
          keyboardShouldPersistTaps="handled"
        >
          <AgentApprovalList />
        </ScrollView>
      ) : null}
      {requests.length > 0 ? (
        <View className="shrink-0 gap-2 px-4 pb-3">
          {requests.map((request) => (
            <SentRequestCard key={request.id} request={request} />
          ))}
        </View>
      ) : null}
    </>
  );
}
