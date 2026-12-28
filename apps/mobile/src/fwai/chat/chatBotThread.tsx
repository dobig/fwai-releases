// fwai: a thread bound to a group as its AI says so where its owner sees it: a bar above
// the composer (pause, resume, unbind, open the group) and a mark on its thread list row; a thread
// in several groups lists each group's actions in a submenu (dobig/fwai_code#723).
import { useAtomSet, useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import { isPersonalAgentOwnThreadId } from "@t3tools/client-runtime/fwai/personal-agent-threads";
import {
  CHAT_BOT_COPY,
  CHAT_COPY,
  chatBotCopy,
  chatBotStatusText,
  chatBotThreadBindings,
  chatBotThreadDetail,
  chatBotThreadLabel,
  chatBotThreadStatus,
} from "@t3tools/client-runtime/state/chat";
import {
  AuthOrchestrationOperateScope,
  type ChatBot,
  isFwaiChatBotDeliveryThreadId,
  type EnvironmentId,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import type { MenuAction } from "@react-native-menu/menu";
import { useMessages } from "gt-react-native";
import type { ReactNode } from "react";
import { View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { Button } from "../../components/ui/Button";
import { Menu } from "../../components/ui/Menu";
import { Sheet } from "../../components/ui/Sheet";
import { chat, chatBotsState } from "../../state/chat";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useIsSharedEnvironment } from "../../state/sharing";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  type ChatBotBarItem,
  chatBotBarItems,
  parseChatBotBarAction,
} from "./chatBotThreadActions";
import { reportChatResult } from "./chatPeople";

/** The live group AIs bound to this thread, one per group (dobig/fwai_code#723). */
function useBoundBots(environmentId: EnvironmentId, threadId: ThreadId): ReadonlyArray<ChatBot> {
  const state = useAtomValue(chatBotsState.stateAtom(environmentId));
  return chatBotThreadBindings(state?.bots ?? [], threadId);
}

/** Only while messages are on and the environment is the viewer's own. */
function useShowsBots(environmentId: EnvironmentId | null) {
  const enabled = useAtomValue(chat.enabledAtom);
  const shared = useIsSharedEnvironment(environmentId);
  return environmentId !== null && enabled && !shared;
}

/** Every bound group's name, in binding order. */
function useGroupTitles(bots: ReadonlyArray<ChatBot>): ReadonlyArray<string> {
  const m = useMessages();
  const titles = useAtomValue(
    chat.groupTitlesAtom(bots.map((bot) => bot.conversationId).join("\n")),
  );
  return titles.map((title) => title ?? m(CHAT_BOT_COPY.groupAi));
}

function Bar(props: {
  readonly environmentId: EnvironmentId;
  readonly bots: ReadonlyArray<ChatBot>;
}) {
  const m = useMessages();
  const navigation = useNavigation();
  const { bots } = props;
  const titles = useGroupTitles(bots);
  const update = useAtomCommand(chat.updateBot, { reportFailure: false });
  const unbind = useAtomCommand(serverEnvironment.unbindChatBot, { reportFailure: false });
  const bump = useAtomSet(chatBotsState.versionAtom(props.environmentId));
  const label = chatBotThreadLabel(titles, m);
  const canOperate = useEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope);
  const single = bots.length === 1;
  const status = chatBotThreadStatus(bots);
  const shown = status === null ? label : `${label} · ${chatBotStatusText(status, m)}`;
  const actions = chatBotBarItems(bots, titles, canOperate, m);
  const toMenu = (item: ChatBotBarItem): MenuAction => ({
    id: item.id,
    title: item.title,
    ...(item.subtitle === undefined ? {} : { subtitle: item.subtitle }),
    ...(item.destructive === true ? { attributes: { destructive: true } } : {}),
    ...(item.subactions === undefined ? {} : { subactions: item.subactions.map(toMenu) }),
  });
  const onAction = (event: string) => {
    const parsed = parseChatBotBarAction(event);
    const index = parsed === null ? -1 : bots.findIndex((item) => item.id === parsed.botId);
    const bot = bots[index];
    if (parsed === null || bot === undefined) return;
    const { action } = parsed;
    switch (action) {
      case "open":
        navigation.navigate("ChatConversation", { conversationId: bot.conversationId });
        return;
      case "pause":
      case "resume":
        void update({
          conversationId: bot.conversationId,
          botId: bot.id,
          paused: action === "pause",
        }).then((result) => {
          reportChatResult(result);
          bump((version) => version + 1);
        });
        return;
      case "unbind":
        Dialog.confirm({
          title: single
            ? chatBotCopy.removeTitle(bot.name, m)
            : chatBotCopy.removeFromGroupTitle(bot.name, titles[index]!, m),
          message: m(CHAT_BOT_COPY.unbindDetail),
          cancelText: m(CHAT_COPY.cancel),
          confirmText: m(CHAT_BOT_COPY.unbind),
          destructive: true,
          onConfirm: () =>
            void unbind({ environmentId: bot.environmentId, input: { botId: bot.id } }).then(
              (result) => {
                reportChatResult(result);
                bump((version) => version + 1);
              },
            ),
        });
    }
  };
  return (
    <Menu
      accessibilityLabel={shown}
      title={label}
      actions={actions.map(toMenu)}
      onPressAction={({ nativeEvent }) => onAction(nativeEvent.event)}
    >
      <View className="flex-row items-center gap-2 px-4 pb-2">
        <SymbolView name="robot" size={12} tintColorClassName="accent-foreground-muted" />
        <Text className="min-w-0 flex-1 text-xs text-foreground-muted" numberOfLines={1}>
          {shown}
        </Text>
        <SymbolView name="ellipsis" size={14} tintColorClassName="accent-foreground-muted" />
      </View>
    </Menu>
  );
}

function BoundBar(props: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId }) {
  const bots = useBoundBots(props.environmentId, props.threadId);
  return bots.length === 0 ? null : <Bar environmentId={props.environmentId} bots={bots} />;
}

/** Above the composer of a thread that is a group's AI, or several groups'. */
export function ChatBotThreadBar(props: { readonly threadRef: ScopedThreadRef | null }) {
  const show = useShowsBots(props.threadRef?.environmentId ?? null);
  return show && props.threadRef !== null ? (
    <BoundBar environmentId={props.threadRef.environmentId} threadId={props.threadRef.threadId} />
  ) : null;
}

function RowBadge(props: { readonly bots: ReadonlyArray<ChatBot> }) {
  const m = useMessages();
  const titles = useGroupTitles(props.bots);
  return (
    <View accessible accessibilityLabel={chatBotThreadDetail(titles, m)}>
      <SymbolView name="robot" size={11} tintColorClassName="accent-foreground-muted" />
    </View>
  );
}

function BoundRowBadge(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const bots = useBoundBots(props.environmentId, props.threadId);
  return bots.length === 0 ? null : <RowBadge bots={bots} />;
}

/** Whether a thread list row shows the group AI mark, so the row makes room for it. */
export function useFwaiChatBotRowBadgeShown(thread: {
  readonly environmentId: EnvironmentId;
  readonly id: ThreadId;
}): boolean {
  const shows = useShowsBots(thread.environmentId);
  return useBoundBots(thread.environmentId, thread.id).length > 0 && shows;
}

/** On a thread list row: a small AI mark when the thread works for a group, naming every group. */
export function FwaiChatBotRowBadge(props: {
  readonly thread: { readonly environmentId: EnvironmentId; readonly id: ThreadId };
}) {
  const { environmentId, id } = props.thread;
  return useShowsBots(environmentId) ? (
    <BoundRowBadge environmentId={environmentId} threadId={id} />
  ) : null;
}

/**
 * Before the share sheet: a thread a group chat's AI runs in is never shared (the environment
 * refuses too), so this says to unbind it first instead of offering shares that would fail.
 */
export function FwaiChatBotShareGate(props: {
  readonly threadRef: ScopedThreadRef;
  readonly onClose: () => void;
  readonly children: ReactNode;
}) {
  const m = useMessages();
  const shared = useIsSharedEnvironment(props.threadRef.environmentId);
  const state = useAtomValue(chatBotsState.stateAtom(props.threadRef.environmentId));
  // The personal agent's own conversations are their owner's alone.
  const agents = !shared && isPersonalAgentOwnThreadId(props.threadRef.threadId);
  // A group request's side chat is known by its id, whatever the bots' state.
  const request = !shared && isFwaiChatBotDeliveryThreadId(props.threadRef.threadId);
  const bound =
    agents ||
    request ||
    (!shared &&
      state?.bots.some(
        (bot) => bot.threadId === props.threadRef.threadId && bot.status !== "removed",
      ) === true);
  if (!bound) return props.children;
  return (
    <Sheet
      title={m(agents ? CHAT_BOT_COPY.agentShareBlockedTitle : CHAT_BOT_COPY.shareBlockedTitle)}
      onClose={props.onClose}
    >
      <View className="gap-4 px-5 pt-2 pb-8">
        <Text textRole="body" className="text-foreground-muted">
          {m(
            agents
              ? CHAT_BOT_COPY.agentShareBlockedDetail
              : request
                ? CHAT_BOT_COPY.requestShareBlockedDetail
                : CHAT_BOT_COPY.shareBlockedDetail,
          )}
        </Text>
        <Button label={m(CHAT_BOT_COPY.done)} tone="primary" onPress={props.onClose} />
      </View>
    </Sheet>
  );
}
