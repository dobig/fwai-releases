// fwai: group AIs in the mobile timeline: replies styled like assistant messages, work in
// progress with stop and cancel, and the sender's note when a mentioned AI did not run.
import { useAtomValue } from "@effect/atom-react";
import { isSharedEnvironmentEntry } from "@t3tools/client-runtime/connection";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  type SideChatReplyOpening,
  sideChatReplyTarget,
} from "@t3tools/client-runtime/fwai/side-chat-reply";
import { colleagueAvatarColor } from "@t3tools/client-runtime/sharing/colleagues";
import {
  CHAT_BOT_COPY,
  CHAT_COPY,
  CHAT_SCHEDULE_RUN_COPY,
  chatBotCopy,
  chatBotBackgroundText,
  chatBotDeliveryPhase,
  chatBotDeliveryThreadOf,
  chatCanOpenReplySideChat,
  type ChatBotFailureNotice,
  chatBotFailureNoteText,
  chatBotFailureReasonText,
  type ChatBotOfflineNotice,
  chatBotOfflineNoteText,
  chatBotMentionNoticeText,
  chatBotOpenChainOf,
  chatBotOwnerText,
  chatBotReplyDurationMs,
  chatBotReplyRunView,
  chatBotRunView,
  chatBotTakesRequests,
  type ChatBotTriggerView,
  chatCanCancelDelivery,
  chatCanReviewApproval,
  chatCanEditBot,
  chatCanRemoveBot,
  chatCanStopChain,
  chatGroupAccess,
  chatFormatDuration,
  chatLiveBots,
  type ChatMentionCandidate,
  chatPersonName,
  type RelayChatConversations,
} from "@t3tools/client-runtime/state/chat";
import {
  type ChatBot,
  type ChatBotDeliverySummary,
  type ChatConversationSummary,
  type ChatMessage,
  type EnvironmentId,
  ThreadId,
} from "@t3tools/contracts";
import { useNavigation } from "@react-navigation/native";
import { useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { FwaiGroupConfirmCards } from "../confirmCards/FwaiConfirmCards";
import { BotPermissionCards } from "./chatBotPermissionCards";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { openSideChatReply } from "./sideChatReply";
import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";
import * as Dialog from "../../components/ui/Dialog";
import { Menu } from "../../components/ui/Menu";
import { useSelectWorkspaceDetail } from "../../features/layout/workspace/useSelectWorkspaceDetail";
import { appAtomRegistry } from "../../state/atom-registry";
import { chat, chatBotsState } from "../../state/chat";
import { useEnvironments } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { environmentThreadShells } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { ChatBadge } from "./ChatBadge";
import { MessageAttachments } from "./chatAttachments";
import { ChatMarkdown } from "./chatMarkdown";
import { ChatAuthorName, ChatRowLayout } from "./chatMessageRow";
import { ChatAvatar, reportChatResult, useChatSelfId } from "./chatPeople";

/** Reads the environment's group AIs again, so its thread header follows a change made here. */
export function bumpBotEnvironment(environmentId: EnvironmentId) {
  appAtomRegistry.update(chatBotsState.versionAtom(environmentId), (version) => version + 1);
}

/** Reports a change to an AI and, once it took, refreshes what its environment shows. */
export const reportBotChange =
  (environmentId: EnvironmentId) => (result: Parameters<typeof reportChatResult>[0]) => {
    reportChatResult(result);
    if (result._tag === "Success") bumpBotEnvironment(environmentId);
  };

/** Asks first, then takes the AI out of the group. */
export function useConfirmRemoveBot(conversationId: string) {
  const m = useMessages();
  const removeBot = useAtomCommand(chat.removeBot, { reportFailure: false });
  return (bot: ChatBot, after?: () => void) =>
    Dialog.confirm({
      title: chatBotCopy.removeTitle(bot.name, m),
      message: m(CHAT_BOT_COPY.removeDetail),
      cancelText: m(CHAT_COPY.cancel),
      confirmText: m(CHAT_BOT_COPY.removeConfirm),
      destructive: true,
      onConfirm: () =>
        void removeBot({ conversationId, botId: bot.id }).then((result) => {
          reportBotChange(bot.environmentId)(result);
          if (result._tag === "Success") after?.();
        }),
    });
}

type BotHeaderAction = "settings" | "pause" | "resume" | "open" | "remove";

const BOT_SIZES = { sm: 20, md: 32, lg: 40 } as const;

/** A rounded square coloured from the bot id: people are round, AIs are not. */
export function BotAvatar(props: {
  readonly botId: string;
  readonly name: string;
  readonly size?: keyof typeof BOT_SIZES;
}) {
  const size = BOT_SIZES[props.size ?? "md"];
  return (
    <View
      accessible={false}
      className="items-center justify-center"
      style={{
        width: size,
        height: size,
        borderRadius: Math.round(size * 0.28),
        backgroundColor: colleagueAvatarColor(props.botId),
      }}
    >
      {size >= 28 ? (
        <SymbolView name="robot" size={Math.round(size * 0.55)} tintColorClassName="accent-white" />
      ) : (
        <Text className="font-t3-medium text-white" style={{ fontSize: Math.round(size * 0.42) }}>
          {props.name.slice(0, 1).toUpperCase()}
        </Text>
      )}
    </View>
  );
}

/** AIs a message can mention, paused and broken ones marked so the picker greys them. */
export function useBotMentionCandidates(
  summary: ChatConversationSummary,
): ReadonlyArray<ChatMentionCandidate> {
  const group = useAtomValue(chat.groupAtom(summary.id));
  if (summary.kind !== "group") return [];
  return chatLiveBots(group.bots).map((bot) => ({
    userId: bot.id,
    username: bot.name,
    kind: "bot" as const,
    disabled: !chatBotTakesRequests(bot.status),
  }));
}

function MetaChip(props: { readonly children: React.ReactNode; readonly primary?: boolean }) {
  return (
    <View
      className={cn(
        "flex-row items-center gap-1 rounded-full px-2 py-0.5",
        props.primary ? "bg-primary/10" : "bg-subtle",
      )}
    >
      {props.children}
    </View>
  );
}

function TriggerChip(props: {
  readonly trigger: ChatBotTriggerView;
  readonly selfId: string | null;
}) {
  const m = useMessages();
  const { trigger } = props;
  const personName = (person: { readonly userId: string; readonly username: string | null }) =>
    person.userId === props.selfId ? m(CHAT_COPY.you) : chatPersonName(person.username, m);
  const text =
    trigger.kind === "user"
      ? chatBotCopy.mentionedBy(personName(trigger), m)
      : trigger.kind === "agent"
        ? trigger.root === null
          ? chatBotCopy.wokenByBot(trigger.botName, m)
          : chatBotCopy.wokenBy(trigger.botName, personName(trigger.root), m)
        : chatBotCopy.scheduledBy(trigger.scheduleName, m);
  return (
    <MetaChip>
      {trigger.kind === "user" ? (
        <ChatAvatar userId={trigger.userId} name={personName(trigger)} size="sm" />
      ) : trigger.kind === "agent" ? (
        <BotAvatar botId={trigger.botId} name={trigger.botName} size="sm" />
      ) : (
        <SymbolView name="clock" size={12} tintColorClassName="accent-foreground-muted" />
      )}
      <Text numberOfLines={1} className="shrink text-xs text-foreground-muted">
        {text}
      </Text>
    </MetaChip>
  );
}

/** An AI's name, the menu of what the reader may do to it, and its badges. */
export function BotAuthor(props: {
  readonly summary: ChatConversationSummary;
  readonly bot: ChatBot | undefined;
  readonly fallbackName: string;
}) {
  const m = useMessages();
  const navigation = useNavigation();
  const selectDetail = useSelectWorkspaceDetail();
  const selfId = useChatSelfId();
  const { environments } = useEnvironments();
  const update = useAtomCommand(chat.updateBot, { reportFailure: false });
  const confirmRemove = useConfirmRemoveBot(props.summary.id);
  const { bot } = props;
  const name = bot?.name ?? props.fallbackName;
  const row = (
    <View className="shrink flex-row items-center gap-1.5">
      <ChatAuthorName>{name}</ChatAuthorName>
      <ChatBadge tone="ai" label={m(CHAT_BOT_COPY.ai)} />
      {bot?.status === "offline" ? (
        <ChatBadge tone="muted" label={m(CHAT_BOT_COPY.statusOffline)} />
      ) : null}
    </View>
  );
  if (bot === undefined) return row;
  const access = chatGroupAccess(props.summary, selfId);
  const member = access.role !== null && props.summary.readonlyReason !== "dissolved";
  const live = bot.status !== "removed";
  const editable = member && live && chatCanEditBot(bot, selfId);
  const actions: Array<{ id: BotHeaderAction; title: string; destructive?: boolean }> = [
    { id: "settings", title: m(editable ? CHAT_BOT_COPY.settings : CHAT_BOT_COPY.viewSettings) },
    ...(editable && chatBotTakesRequests(bot.status)
      ? [{ id: "pause" as const, title: m(CHAT_BOT_COPY.pause) }]
      : []),
    ...(editable && bot.status === "paused"
      ? [{ id: "resume" as const, title: m(CHAT_BOT_COPY.resume) }]
      : []),
    ...(live &&
    chatCanEditBot(bot, selfId) &&
    environments.some((environment) => environment.environmentId === bot.environmentId)
      ? [{ id: "open" as const, title: m(CHAT_BOT_COPY.openThread) }]
      : []),
    ...(member && live && chatCanRemoveBot(bot, selfId, access)
      ? [{ id: "remove" as const, title: m(CHAT_BOT_COPY.removeFromGroup), destructive: true }]
      : []),
  ];
  const onAction = (action: BotHeaderAction) => {
    switch (action) {
      case "settings":
        navigation.navigate("ChatBotSettings", {
          conversationId: props.summary.id,
          botId: bot.id,
        });
        return;
      case "pause":
      case "resume":
        void update({
          conversationId: props.summary.id,
          botId: bot.id,
          paused: action === "pause",
        }).then(reportBotChange(bot.environmentId));
        return;
      case "open":
        selectDetail({
          name: "Thread",
          params: { environmentId: String(bot.environmentId), threadId: String(bot.threadId) },
        });
        return;
      case "remove":
        confirmRemove(bot);
    }
  };
  return (
    <Menu
      accessibilityLabel={`${m(CHAT_BOT_COPY.settings)}: ${name}`}
      title={name}
      actions={actions.map((action) => ({
        id: action.id,
        title: action.title,
        ...(action.destructive === true ? { attributes: { destructive: true } } : {}),
      }))}
      onPressAction={({ nativeEvent }) => onAction(nativeEvent.event as BotHeaderAction)}
    >
      {row}
    </Menu>
  );
}

function LinkButton(props: { readonly label: string; readonly onPress: () => void }) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.label}
      onPress={props.onPress}
      className="rounded-full px-2 py-0.5 active:opacity-60"
    >
      <Text className="font-t3-medium text-xs text-primary-text">{props.label}</Text>
    </Pressable>
  );
}

/** An AI reply: what woke it, its place in a chain and whom it woke, like an assistant message. */
export function BotReplyRow(props: {
  readonly summary: ChatConversationSummary;
  readonly message: ChatMessage;
  readonly messages: ReadonlyMap<number, ChatMessage>;
  /** A link or the code copy button in the reply had the touch. */
  readonly onInnerPress?: () => void;
  /** Opened from a scheduled task's card, which already names the task: no chip says what woke it. */
  readonly hideTrigger?: boolean;
  /** Above the reply: the line a scheduled run folded in place collapses from. */
  readonly lead?: React.ReactNode;
  /** A scheduled run in place its AI marked handled. */
  readonly resolved?: boolean;
}) {
  const m = useMessages();
  const selfId = useChatSelfId();
  const group = useAtomValue(chat.groupAtom(props.summary.id));
  const stopChain = useAtomCommand(chat.stopBotChain, { reportFailure: false });
  const { message } = props;
  const access = chatGroupAccess(props.summary, selfId);
  const bot = group.bots.find((item) => item.id === message.authorId);
  const run = chatBotReplyRunView(message, props.messages, group.bots);
  const duration = chatBotReplyDurationMs(message, props.messages);
  const woken = message.mentions.filter((mention) => mention.kind === "bot");
  const openChain = chatBotOpenChainOf(message, group.deliveries);
  const canStop =
    openChain !== null &&
    chatCanStopChain(openChain, group.deliveries, group.bots, selfId, access, props.messages);
  const name = bot?.name ?? message.authorUsername ?? "AI";
  const meta = [
    bot === undefined ? null : chatBotOwnerText(bot, selfId, m),
    bot?.status === "removed" ? m(CHAT_BOT_COPY.removed) : null,
    duration === null ? null : chatBotCopy.tookFor(chatFormatDuration(duration), m),
  ].filter((part) => part !== null);
  const request = useOpenRequest();
  const sideChat = chatCanOpenReplySideChat(message, bot, selfId) && request.reachable(bot);
  const trigger = props.hideTrigger === true ? null : run.trigger;
  const resolved = props.resolved === true && props.lead === undefined;
  const chips =
    trigger !== null ||
    resolved ||
    (run.hop !== null && run.hop > 1) ||
    woken.length > 0 ||
    canStop ||
    sideChat;
  return (
    <ChatRowLayout
      startsRun
      at={message.createdAt}
      avatar={<BotAvatar botId={message.authorId} name={name} />}
      author={<BotAuthor summary={props.summary} bot={bot} fallbackName={name} />}
    >
      {meta.length > 0 ? (
        <Text textRole="caption" numberOfLines={1} className="text-foreground-muted">
          {meta.join(" · ")}
        </Text>
      ) : null}
      {props.lead === undefined ? null : <View className="pt-1 pb-1.5">{props.lead}</View>}
      <ChatMarkdown
        text={message.body}
        {...(props.onInnerPress === undefined ? {} : { onInnerPress: props.onInnerPress })}
      />
      {message.attachments !== undefined && message.attachments.length > 0 ? (
        <View className="pt-1.5">
          <MessageAttachments
            conversationId={props.summary.id}
            seq={message.seq}
            attachments={message.attachments}
            mine={false}
          />
        </View>
      ) : null}
      {chips ? (
        <View className="flex-row flex-wrap items-center gap-1.5 pt-1">
          {trigger !== null ? <TriggerChip trigger={trigger} selfId={selfId} /> : null}
          {resolved ? <ChatBadge tone="muted" label={m(CHAT_SCHEDULE_RUN_COPY.resolved)} /> : null}
          {run.hop !== null && run.hop > 1 ? (
            <MetaChip>
              <Text className="text-xs text-foreground-muted">{chatBotCopy.hop(run.hop, m)}</Text>
            </MetaChip>
          ) : null}
          {woken.map((mention) => (
            <MetaChip key={mention.id} primary>
              <Text className="text-xs text-primary-text">
                {chatBotCopy.woke(
                  group.bots.find((item) => item.id === mention.id)?.name ?? "AI",
                  m,
                )}
              </Text>
            </MetaChip>
          ))}
          {canStop ? (
            <LinkButton
              label={m(CHAT_BOT_COPY.stopChain)}
              onPress={() =>
                void stopChain({ conversationId: props.summary.id, chainId: openChain! }).then(
                  reportChatResult,
                )
              }
            />
          ) : null}
          {sideChat && bot !== undefined && message.botRun !== undefined ? (
            <LinkButton
              label={m(CHAT_BOT_COPY.openSideChat)}
              onPress={() =>
                request.open(bot, message.botRun!.deliveryId, {
                  opening: "sideChat",
                  reply: message,
                })
              }
            />
          ) : null}
        </View>
      ) : null}
      <BotPermissionCards summary={props.summary} seq={message.seq} />
    </ChatRowLayout>
  );
}

/**
 * For the AI's owner: opens the side chat a request ran in (its topic's), or the AI's thread when
 * it ran there. The environment knows which; for an older one the id decides.
 */
function useOpenRequest() {
  const selectDetail = useSelectWorkspaceDetail();
  const { environments } = useEnvironments();
  const lookup = useAtomCommand(serverEnvironment.chatBotDeliveryThread, {
    reportFailure: false,
  });
  /** `at`: open it at the message, `reply`'s answer for "Side chat"; approvals open it as it is. */
  const open = (
    bot: ChatBot,
    deliveryId: string,
    at?: {
      readonly opening: SideChatReplyOpening;
      readonly reply?: Pick<ChatMessage, "createdAt">;
    },
  ) => {
    const input = {
      deliveryId,
      ...(at?.reply === undefined ? {} : { sentAt: at.reply.createdAt }),
    };
    void lookup({ environmentId: bot.environmentId, input }).then((result) => {
      const found = result._tag === "Success" ? result.value : null;
      const known = found?.threadId ?? null;
      const target =
        known === null || at === undefined ? null : sideChatReplyTarget(found, at.opening);
      if (known !== null && target !== null) {
        openSideChatReply(scopedThreadKey(bot.environmentId, known), target);
      }
      const threadId =
        known ??
        chatBotDeliveryThreadOf(
          bot,
          deliveryId,
          (id) =>
            appAtomRegistry.get(
              environmentThreadShells.threadShellAtom(
                scopeThreadRef(bot.environmentId, ThreadId.make(id)),
              ),
            ) !== null,
        ).threadId;
      selectDetail({
        name: "Thread",
        params: { environmentId: String(bot.environmentId), threadId },
      });
    });
  };
  const reachable = (bot: ChatBot | undefined) =>
    bot !== undefined &&
    environments.some((environment) => environment.environmentId === bot.environmentId);
  return { open, reachable };
}

/** An AI still on it: working, waiting its turn, or waiting for its owner's approval. */
export function BotDeliveryRow(props: {
  readonly summary: ChatConversationSummary;
  readonly delivery: ChatBotDeliverySummary;
  readonly messages: ReadonlyMap<number, ChatMessage>;
}) {
  const m = useMessages();
  const selfId = useChatSelfId();
  const group = useAtomValue(chat.groupAtom(props.summary.id));
  const cancel = useAtomCommand(chat.cancelBotDelivery, { reportFailure: false });
  const stopChain = useAtomCommand(chat.stopBotChain, { reportFailure: false });
  const { delivery } = props;
  const access = chatGroupAccess(props.summary, selfId);
  const bot = group.bots.find((item) => item.id === delivery.botId);
  const phase = chatBotDeliveryPhase(delivery.state, delivery.background);
  const run = chatBotRunView(delivery.triggerSeq, props.messages, group.bots);
  const owner = chatPersonName(bot?.ownerUsername ?? null, m);
  const canCancel = chatCanCancelDelivery(delivery, bot, selfId, access);
  const request = useOpenRequest();
  const canReview = chatCanReviewApproval(delivery, bot, selfId) && request.reachable(bot);
  const chainLength = group.deliveries.filter((item) => item.chainId === delivery.chainId).length;
  const canStopChain =
    (delivery.hop > 1 || chainLength > 1) &&
    chatCanStopChain(
      delivery.chainId,
      group.deliveries,
      group.bots,
      selfId,
      access,
      props.messages,
    );
  const name = bot?.name ?? "AI";
  return (
    <ChatRowLayout
      startsRun
      at={delivery.createdAt}
      avatar={<BotAvatar botId={delivery.botId} name={name} />}
      author={<BotAuthor summary={props.summary} bot={bot} fallbackName={name} />}
    >
      {bot !== undefined ? (
        <Text textRole="caption" numberOfLines={1} className="text-foreground-muted">
          {chatBotOwnerText(bot, selfId, m)}
        </Text>
      ) : null}
      <View
        accessibilityRole="summary"
        className={cn(
          "mt-1 flex-row flex-wrap items-center gap-2 self-start rounded-2xl px-3 py-2",
          phase === "waiting" ? "border border-warning-border bg-warning" : "bg-grouped-card",
        )}
      >
        {phase === "waiting" ? (
          <SymbolView
            name="exclamationmark.triangle"
            size={13}
            tintColorClassName="accent-warning-foreground"
          />
        ) : phase === "background" ? null : (
          <AppActivityIndicator size="small" animating={phase === "working"} />
        )}
        {phase === "background" && delivery.background !== undefined ? (
          // The note can be long: its icon stays beside it when the row wraps.
          <View className="shrink flex-row items-start gap-2">
            <View className="pt-0.5">
              <SymbolView name="clock" size={13} tintColorClassName="accent-foreground-muted" />
            </View>
            <Text className="shrink font-t3-medium text-sm text-foreground">
              {chatBotBackgroundText(delivery.background, m)}
            </Text>
          </View>
        ) : (
          <Text className="font-t3-medium text-sm text-foreground">
            {phase === "waiting"
              ? bot?.ownerUserId === selfId
                ? m(CHAT_BOT_COPY.waitingForYou)
                : chatBotCopy.waitingFor(owner, m)
              : m(phase === "working" ? CHAT_BOT_COPY.working : CHAT_BOT_COPY.queued)}
          </Text>
        )}
        {/* The actions wrap together, never one alone under the status. */}
        {canReview || canCancel ? (
          <View className="flex-row items-center gap-2">
            {canReview && bot !== undefined ? (
              <LinkButton
                label={m(CHAT_BOT_COPY.reviewApproval)}
                onPress={() => request.open(bot, delivery.id)}
              />
            ) : null}
            {canCancel ? (
              <LinkButton
                label={m(phase === "waiting" ? CHAT_BOT_COPY.cancel : CHAT_BOT_COPY.stop)}
                onPress={() =>
                  void cancel({ conversationId: props.summary.id, deliveryId: delivery.id }).then(
                    reportChatResult,
                  )
                }
              />
            ) : null}
          </View>
        ) : null}
      </View>
      {canReview && bot !== undefined ? (
        <FwaiGroupConfirmCards environmentId={bot.environmentId} deliveryId={delivery.id} />
      ) : null}
      <View className="flex-row flex-wrap items-center gap-1.5 pt-1">
        {run.trigger !== null ? <TriggerChip trigger={run.trigger} selfId={selfId} /> : null}
        {delivery.hop > 1 ? (
          <MetaChip>
            <Text className="text-xs text-foreground-muted">
              {chatBotCopy.hop(delivery.hop, m)}
            </Text>
          </MetaChip>
        ) : null}
        {canStopChain ? (
          <LinkButton
            label={m(CHAT_BOT_COPY.stopChain)}
            onPress={() =>
              void stopChain({ conversationId: props.summary.id, chainId: delivery.chainId }).then(
                reportChatResult,
              )
            }
          />
        ) : null}
      </View>
    </ChatRowLayout>
  );
}

/** One AI request that failed, under the message that woke it, or its retry while it runs. */
function BotFailureNote(props: {
  readonly summary: ChatConversationSummary;
  readonly notice: ChatBotFailureNotice;
  readonly centered: boolean;
}) {
  const m = useMessages();
  const request = useOpenRequest();
  const group = useAtomValue(chat.groupAtom(props.summary.id));
  const retry = useAtomCommand(chat.retryBotDelivery, { reportFailure: false });
  const cancel = useAtomCommand(chat.cancelBotDelivery, { reportFailure: false });
  const selfId = useChatSelfId();
  const [busy, setBusy] = useState(false);
  const { notice } = props;
  const { delivery, failure } = notice;
  const bot = group.bots.find((item) => item.id === delivery.botId);
  const failed = notice.phase === "failed";
  const { text, waiting } = chatBotFailureNoteText(notice, bot, selfId, m);
  const openable = notice.canOpen && request.reachable(bot);
  const reviewable =
    waiting && chatCanReviewApproval(delivery, bot, selfId) && request.reachable(bot);
  const onRetry = () => {
    setBusy(true);
    void retry({ conversationId: props.summary.id, deliveryId: delivery.id }).then((result) => {
      setBusy(false);
      reportChatResult(result);
    });
  };
  const onOpen = () => {
    if (bot !== undefined) request.open(bot, delivery.id);
  };
  return (
    <View
      accessibilityRole="summary"
      className={cn(
        "gap-1 rounded-2xl bg-grouped-card px-3 py-2",
        props.centered ? "self-center" : "self-start",
      )}
    >
      <View className="flex-row flex-wrap items-center gap-2">
        <SymbolView
          name={
            failed
              ? "exclamationmark.circle"
              : waiting
                ? "exclamationmark.triangle"
                : "arrow.clockwise"
          }
          size={13}
          tintColorClassName={
            failed
              ? "accent-danger-foreground"
              : waiting
                ? "accent-warning-foreground"
                : "accent-foreground-muted"
          }
        />
        <Text className="shrink font-t3-medium text-sm text-foreground">{text}</Text>
        {notice.canRetry && !busy ? (
          <LinkButton label={m(CHAT_BOT_COPY.retry)} onPress={onRetry} />
        ) : null}
        {reviewable ? (
          <LinkButton label={m(CHAT_BOT_COPY.reviewApproval)} onPress={onOpen} />
        ) : null}
        {openable ? (
          <LinkButton
            label={m(CHAT_BOT_COPY.openRequest)}
            onPress={() => {
              if (bot !== undefined) request.open(bot, delivery.id, { opening: "open" });
            }}
          />
        ) : null}
        {/* The retry's own work row is left out of the timeline's end: stopping it is here. */}
        {!failed &&
        chatCanCancelDelivery(delivery, bot, selfId, chatGroupAccess(props.summary, selfId)) ? (
          <LinkButton
            label={m(waiting ? CHAT_BOT_COPY.cancel : CHAT_BOT_COPY.stop)}
            onPress={() =>
              void cancel({ conversationId: props.summary.id, deliveryId: delivery.id }).then(
                reportChatResult,
              )
            }
          />
        ) : null}
      </View>
      {reviewable && bot !== undefined ? (
        <FwaiGroupConfirmCards environmentId={bot.environmentId} deliveryId={delivery.id} />
      ) : null}
      {failure !== undefined ? (
        <View className="gap-0.5">
          <Text className="text-xs text-foreground-muted">
            {chatBotFailureReasonText(failure.reason, m)}
          </Text>
          {failure.detail !== undefined ? (
            <Text selectable className="font-mono text-xs text-foreground-muted">
              {failure.detail}
            </Text>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

/**
 * Under the message that woke them: AI requests that failed, with why, retry and open for whoever
 * may; and a retry while it runs. Drawn from the group's deliveries, never a message.
 */
export function BotFailureNotices(props: {
  readonly summary: ChatConversationSummary;
  readonly notices: ReadonlyArray<ChatBotFailureNotice>;
  readonly centered: boolean;
}) {
  return (
    <View className="gap-1 pt-1">
      {props.notices.map((notice) => (
        <BotFailureNote
          key={notice.delivery.id}
          summary={props.summary}
          notice={notice}
          centered={props.centered}
        />
      ))}
    </View>
  );
}

/**
 * Under the message that woke them: AIs whose request waits while they are offline, for whoever
 * asked and the AI's owner. Drawn from the group's deliveries, never a message.
 */
export function BotOfflineNotices(props: {
  readonly notices: ReadonlyArray<ChatBotOfflineNotice>;
  readonly centered: boolean;
}) {
  const m = useMessages();
  const { environments } = useEnvironments();
  // The owner's own environment list names it; a shared one is someone else's.
  const labelOf = (environmentId: EnvironmentId) =>
    environments.find(
      (environment) =>
        environment.environmentId === environmentId && !isSharedEnvironmentEntry(environment.entry),
    )?.label ?? null;
  return (
    <View className={cn("gap-0.5 pt-1", props.centered ? "items-center" : "items-start")}>
      {props.notices.map((notice) => (
        <View
          key={notice.bot.id}
          accessibilityRole="summary"
          className="max-w-full flex-row items-start gap-1.5"
        >
          <SymbolView
            name="wifi.slash"
            size={12}
            tintColorClassName="accent-foreground-muted"
            className="mt-0.5"
          />
          <Text className="shrink text-xs text-foreground-muted">
            {chatBotOfflineNoteText(notice, labelOf(notice.bot.environmentId), m)}
          </Text>
        </View>
      ))}
    </View>
  );
}

/** Under the sender's own message: the AIs it named that did not run, and only that. */
export function BotMentionNotices(props: {
  readonly summary: ChatConversationSummary;
  readonly notices: ReadonlyArray<RelayChatConversations.ChatBotMentionNotice>;
}) {
  const m = useMessages();
  const group = useAtomValue(chat.groupAtom(props.summary.id));
  return (
    <View className="items-start gap-0.5 pt-0.5">
      {props.notices.map((notice) => {
        const text = chatBotMentionNoticeText(
          notice.outcome,
          group.bots.find((bot) => bot.id === notice.botId)?.name ?? "AI",
          m,
        );
        return text === null ? null : (
          <Text key={notice.botId} className="text-xs text-foreground-muted">
            {text}
          </Text>
        );
      })}
    </View>
  );
}
