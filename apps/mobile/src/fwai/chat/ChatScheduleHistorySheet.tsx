// fwai: a group scheduled task's runs, opened from its card in the timeline: one run in full, or
// every run one line each.
import { useAtomValue } from "@effect/atom-react";
import { type StaticScreenProps, useNavigation } from "@react-navigation/native";
import {
  CHAT_COPY,
  CHAT_SCHEDULE_RUN_COPY,
  chatFoldScheduleRuns,
  chatScheduleRunCopy,
  chatScheduleTaskCard,
} from "@t3tools/client-runtime/state/chat";
import { useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { Button } from "../../components/ui/Button";
import { chat } from "../../state/chat";
import { useAtomCommand } from "../../state/use-atom-command";
import { BotReplyRow } from "./chatBots";
import { MessageActionsMenu } from "./chatMessageActions";
import { useChatSelfId } from "./chatPeople";
import { ScheduleRunLine, ScheduleRunsBox } from "./chatScheduleCard";
import { ChatSheet } from "./ChatSheet";

/**
 * `ChatScheduleHistory`: one run in full (`seq`), with what the reader may do to it on a long
 * press, else the loaded runs of the task, newest first; more come in as the timeline loads
 * earlier messages. A run of the task's card goes on to the list.
 */
export function ChatScheduleHistorySheet(
  props: StaticScreenProps<{
    readonly conversationId: string;
    readonly scheduleId: string;
    readonly seq?: number;
  }>,
) {
  const m = useMessages();
  const navigation = useNavigation();
  const selfId = useChatSelfId();
  const { conversationId, scheduleId } = props.route.params;
  const [seq, setSeq] = useState<number | null>(props.route.params.seq ?? null);
  const summary = useAtomValue(chat.conversationAtom(conversationId));
  const timeline = useAtomValue(chat.timelineAtom(conversationId));
  const loadOlder = useAtomCommand(chat.loadOlder, { reportFailure: false });
  const card = chatScheduleTaskCard(chatFoldScheduleRuns(timeline.messages, true), scheduleId);
  const bySeq = new Map(timeline.messages.map((message) => [message.seq, message]));
  const found = seq === null ? undefined : bySeq.get(seq);
  const run = found?.recalled === undefined ? found : undefined;
  // The run taken back: the list, while the task has runs left.
  if (seq !== null && run === undefined && card !== undefined) setSeq(null);
  const close = () => navigation.goBack();
  const name =
    card?.scheduleName ??
    (run?.botRun?.trigger?.kind === "schedule" ? run.botRun.trigger.scheduleName : "");
  // Every run taken back, or the conversation gone: nothing is left to show.
  if (summary === null || (run === undefined && card === undefined)) {
    return (
      <ChatSheet title={name} onClose={close}>
        <View />
      </ChatSheet>
    );
  }
  if (run !== undefined) {
    const listed = card !== undefined && card.history.length > 1 && card.history.includes(run);
    return (
      <ChatSheet
        title={name}
        onClose={close}
        {...(listed
          ? {
              actions: [
                {
                  icon: "list.bullet.indent" as const,
                  accessibilityLabel: m(CHAT_SCHEDULE_RUN_COPY.seeAll),
                  onPress: () => setSeq(null),
                },
              ],
            }
          : {})}
      >
        <MessageActionsMenu
          summary={summary}
          message={run}
          selfId={selfId}
          onEdit={() => undefined}
          onReply={close}
        >
          <BotReplyRow summary={summary} message={run} messages={bySeq} hideTrigger />
        </MessageActionsMenu>
      </ChatSheet>
    );
  }
  return (
    <ChatSheet
      title={name}
      subtitle={chatScheduleRunCopy.runCount(card!.history.length, m)}
      onClose={close}
    >
      <View className="gap-4">
        <ScheduleRunsBox>
          {card!.history.map((item) => (
            <ScheduleRunLine key={item.seq} run={item} onPress={() => setSeq(item.seq)} />
          ))}
        </ScheduleRunsBox>
        {timeline.hasOlder ? (
          <View className="items-center">
            <Button
              size="compact"
              tone="text"
              label={m(CHAT_COPY.loadEarlier)}
              loading={timeline.loadingOlder}
              onPress={() => void loadOlder(conversationId)}
            />
          </View>
        ) : null}
      </View>
    </ChatSheet>
  );
}
