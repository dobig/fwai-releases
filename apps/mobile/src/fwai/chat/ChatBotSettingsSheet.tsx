// fwai: an AI's settings sheet. Its owner changes how it works and what it may do; everyone else
// reads who may wake it, never its permissions.
// Its owner and the group's owner and admins can remove it from here.
import { useAtomValue } from "@effect/atom-react";
import { StackActions, type StaticScreenProps, useNavigation } from "@react-navigation/native";
import {
  CHAT_BOT_COPY,
  CHAT_BOT_CONCURRENCY_CHOICES,
  CHAT_BOT_SCHEDULE_DISPLAYS,
  CHAT_COPY,
  chatBotOwnerText,
  chatBotPausable,
  chatBotScheduleDisplayText,
  chatBotStatusText,
  chatCanEditBot,
  chatCanRemoveBot,
  chatGroupAccess,
} from "@t3tools/client-runtime/state/chat";
import {
  type ChatBot,
  type ChatBotPolicy,
  type ChatConversationSummary,
  chatBotConcurrentDeliveries,
  chatBotScheduleDisplay,
  DEFAULT_CHAT_BOT_POLICY,
} from "@t3tools/contracts";
import { useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRow } from "../../components/ui/ListRow";
import { BotPermissionRequestsList } from "./chatBotPermissionCards";
import { ListSection } from "../../components/ui/ListSection";
import { ListToggleRow } from "../../components/ui/ListToggleRow";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { chat } from "../../state/chat";
import { useAtomCommand } from "../../state/use-atom-command";
import { ChatBotMentionPolicyField, ChatBotPermissionsSettings } from "./ChatBotGrantEditor";
import { useChatBotModelLabel, useChatBotModelThread } from "./ChatBotModel";
import { ChatBotInstructionsEditor, ChatBotInstructionsText } from "./ChatBotInstructions";
import { BotAvatar, reportBotChange, useConfirmRemoveBot } from "./chatBots";
import { reportChatResult, useChatSelfId } from "./chatPeople";
import { ChatSheet } from "./ChatSheet";

function BotSettings(props: { readonly summary: ChatConversationSummary; readonly bot: ChatBot }) {
  const m = useMessages();
  const navigation = useNavigation();
  const selfId = useChatSelfId();
  const update = useAtomCommand(chat.updateBot, { reportFailure: false });
  const confirmRemove = useConfirmRemoveBot(props.summary.id);
  const group = useAtomValue(chat.groupAtom(props.summary.id));
  const { bot, summary } = props;
  const modelThread = useChatBotModelThread(bot, selfId);
  const modelLabel = useChatBotModelLabel(bot, selfId);
  const access = chatGroupAccess(summary, selfId);
  // Someone who left, was removed, or whose group was dissolved only reads.
  const member = access.role !== null && summary.readonlyReason !== "dissolved";
  const editable = member && chatCanEditBot(bot, selfId) && bot.status !== "removed";
  const removable = member && chatCanRemoveBot(bot, selfId, access) && bot.status !== "removed";
  const setPolicy = (change: Partial<ChatBotPolicy>) =>
    void update({
      conversationId: summary.id,
      botId: bot.id,
      policy: { ...DEFAULT_CHAT_BOT_POLICY, ...bot.policy, ...change },
    }).then(reportChatResult);
  const others = summary.members.filter(
    (member) => member.state === "active" && member.userId !== bot.ownerUserId,
  );
  const [instructions, setInstructions] = useState(bot.instructions ?? "");
  const [savingInstructions, setSavingInstructions] = useState(false);
  const saveInstructions = async () => {
    setSavingInstructions(true);
    const result = await update({
      conversationId: summary.id,
      botId: bot.id,
      instructions: instructions.trim(),
    });
    setSavingInstructions(false);
    reportChatResult(result);
    if (result._tag === "Success") setInstructions(instructions.trim());
  };
  return (
    <ChatSheet title={m(CHAT_BOT_COPY.aiSettings)} onClose={() => navigation.goBack()}>
      <View className="items-center gap-2 pt-2">
        <BotAvatar botId={bot.id} name={bot.name} size="lg" />
        <Text textRole="headline" className="text-center text-foreground">
          {bot.name}
        </Text>
        <Text textRole="footnote" className="text-center text-foreground-muted">
          {`${chatBotOwnerText(bot, selfId, m)} · ${chatBotStatusText(bot.status, m)}`}
        </Text>
        {editable ? null : (
          <Text textRole="footnote" className="text-center text-foreground-muted">
            {m(CHAT_BOT_COPY.onlyOwnerChanges)}
          </Text>
        )}
      </View>
      {editable ? (
        <View className="gap-3">
          <ChatBotInstructionsEditor
            value={instructions}
            onChange={setInstructions}
            visible={bot.instructionsPublic !== false}
            onVisibleChange={(visible) =>
              void update({
                conversationId: summary.id,
                botId: bot.id,
                instructionsPublic: visible,
              }).then(reportChatResult)
            }
          />
          {instructions.trim() !== (bot.instructions ?? "") ? (
            <Button
              label={m(CHAT_COPY.save)}
              tone="primary"
              fullWidth
              loading={savingInstructions}
              disabled={savingInstructions}
              onPress={() => void saveInstructions()}
            />
          ) : null}
        </View>
      ) : bot.instructions ? (
        <ChatBotInstructionsText text={bot.instructions} />
      ) : null}
      {editable && modelThread !== null && modelLabel !== null ? (
        <ListSection title={m(CHAT_BOT_COPY.model)}>
          <ListRow
            label={modelLabel}
            onPress={() =>
              navigation.dispatch(
                StackActions.push("ChatBotModelPicker", {
                  kind: "thread",
                  environmentId: bot.environmentId,
                  threadId: modelThread.id,
                }),
              )
            }
          />
        </ListSection>
      ) : null}
      {editable ? <ChatBotPermissionsSettings summary={summary} bot={bot} access={access} /> : null}
      <ChatBotMentionPolicyField
        policy={bot.policy}
        members={others}
        disabled={!editable}
        onChange={setPolicy}
      />
      <View className="gap-2" pointerEvents={editable ? "auto" : "none"}>
        <Text textRole="footnote" className="px-2 font-t3-medium text-foreground-muted">
          {m(CHAT_BOT_COPY.concurrentDeliveries)}
        </Text>
        <View style={editable ? undefined : { opacity: 0.5 }}>
          <SegmentedControl
            options={CHAT_BOT_CONCURRENCY_CHOICES.map((value) => ({ value, label: value }))}
            selected={String(chatBotConcurrentDeliveries(bot.policy))}
            onSelect={(value) => {
              const picked = Number(value);
              if (picked !== chatBotConcurrentDeliveries(bot.policy)) {
                setPolicy({ concurrentDeliveries: picked });
              }
            }}
          />
        </View>
      </View>
      <View className="gap-2" pointerEvents={editable ? "auto" : "none"}>
        <Text textRole="footnote" className="px-2 font-t3-medium text-foreground-muted">
          {m(CHAT_BOT_COPY.scheduleDisplay)}
        </Text>
        <View style={editable ? undefined : { opacity: 0.5 }}>
          <SegmentedControl
            options={CHAT_BOT_SCHEDULE_DISPLAYS.map((value) => ({
              value,
              label: chatBotScheduleDisplayText(value, m),
            }))}
            selected={chatBotScheduleDisplay(bot.policy)}
            onSelect={(value) => {
              const picked = CHAT_BOT_SCHEDULE_DISPLAYS.find((option) => option === value);
              if (picked !== undefined && picked !== chatBotScheduleDisplay(bot.policy)) {
                setPolicy({ scheduleDisplay: picked });
              }
            }}
          />
        </View>
      </View>
      <ListSection>
        <ListToggleRow
          label={m(CHAT_BOT_COPY.pause)}
          disabled={!editable || !chatBotPausable(bot.status)}
          value={bot.status === "paused"}
          onValueChange={(checked) =>
            void update({ conversationId: summary.id, botId: bot.id, paused: checked }).then(
              reportBotChange(bot.environmentId),
            )
          }
        />
      </ListSection>
      {editable ? <BotPermissionRequestsList bot={bot} botCap={group.botCap} /> : null}
      {removable ? (
        <ListSection>
          <ListActionRow
            tone="danger"
            label={m(CHAT_BOT_COPY.removeFromGroup)}
            onPress={() => confirmRemove(bot, () => navigation.goBack())}
          />
        </ListSection>
      ) : null}
    </ChatSheet>
  );
}

/** `ChatBotSettings`: one AI of a group, by id. */
export function ChatBotSettingsSheet(
  props: StaticScreenProps<{ readonly conversationId: string; readonly botId: string }>,
) {
  const m = useMessages();
  const navigation = useNavigation();
  const { conversationId, botId } = props.route.params;
  const summary = useAtomValue(chat.conversationAtom(conversationId));
  const group = useAtomValue(chat.groupAtom(conversationId));
  const bot = group.bots.find((item) => item.id === botId);
  if (summary === null || bot === undefined) {
    return (
      <ChatSheet title={m(CHAT_BOT_COPY.aiSettings)} onClose={() => navigation.goBack()}>
        <Text textRole="footnote" className="pt-6 text-center text-foreground-muted">
          {m(CHAT_COPY.conversationMissing)}
        </Text>
      </ChatSheet>
    );
  }
  return <BotSettings summary={summary} bot={bot} />;
}
