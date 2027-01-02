import { useAtom, useAtomValue } from "@effect/atom-react";
import { type StaticScreenProps, useIsFocused, useNavigation } from "@react-navigation/native";
import {
  CHAT_BOT_COPY,
  CHAT_COPY,
  chatBotCopy,
  chatBotFailureNotices,
  chatBotOfflineNotices,
  chatBotStatusText,
  chatBotWorkDeliveries,
  chatConversationTitle,
  chatLiveBots,
  chatFoldScheduleRuns,
  chatScheduleDisplayOf,
  chatScheduleRunHidden,
  chatCopy,
  chatFailureText,
  chatPeer,
  chatPersonName,
  chatReadonlyText,
  chatActiveMembers,
  chatInsertMention,
  chatDraftWithText,
  chatMentionMatches,
  chatMentionQueryAt,
  chatMentionsIn,
  CHAT_SEARCH_COPY,
  type ChatMentionCandidate,
  type RelayChatConversations,
  EMPTY_CHAT_DRAFT,
  type ChatDraft,
  type ChatDraftReply,
  type ChatDraftReplyMention,
} from "@t3tools/client-runtime/state/chat";
import type { ChatBot, ChatConversationSummary, ChatMessage } from "@t3tools/contracts";
import { useMessages } from "gt-react-native";
import {
  type ComponentPropsWithRef,
  useEffect,
  useEffectEvent,
  useReducer,
  useRef,
  useState,
} from "react";
import { KeyboardAwareLegendList } from "@legendapp/list/keyboard";
import type { LegendListRef } from "@legendapp/list/react-native";
import {
  Alert,
  AppState,
  type LayoutChangeEvent,
  Platform,
  Pressable,
  ScrollView,
  useWindowDimensions,
  View,
} from "react-native";
import { KeyboardStickyView } from "react-native-keyboard-controller";
import Animated, { useSharedValue } from "react-native-reanimated";

import { AppBar } from "../../components/ui/AppBar";
import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { Button } from "../../components/ui/Button";
import { ReadOnlyComposerBar } from "../../features/threads/ReadOnlyComposerBar";
import {
  ComposerSurface,
  useComposerBottomInset,
  useComposerChrome,
} from "../../components/ComposerSurface";
import { ComposerInlineControl } from "../../components/ComposerToolbar";
import { ComposerAttachmentButton } from "../../features/threads/ComposerAttachmentButton";
import { ChatComposerPill } from "./chatComposerPill";
import { EMPTY_CANDIDATES } from "./chatComposerTokens";
import { NativeScrollViewMarker } from "../../native/NativeScrollViewMarker";
import { chat } from "../../state/chat";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  ChatAvatar,
  ChatLoadFailed,
  reportChatResult,
  useChatSelfId,
  useIsBlocked,
  useExternalCheck,
  useIsExternal,
} from "./chatPeople";
import { composerDraftKey, composerDraftReducer, EMPTY_COMPOSER_DRAFT } from "./composerDraft";
import {
  BotAvatar,
  BotDeliveryRow,
  BotFailureNotices,
  BotMentionNotices,
  BotOfflineNotices,
  BotReplyRow,
  useBotMentionCandidates,
} from "./chatBots";
import { ChatBadge } from "./ChatBadge";
import { EditPill, MessageActionsMenu, RecalledNote } from "./chatMessageActions";
import {
  CHAT_AVATAR_COLUMN,
  ChatAuthorName,
  ChatDayRow,
  ChatMessageText,
  ChatRowLayout,
  ChatSystemRow,
} from "./chatMessageRow";
import { type Row, rowIndexOf, rowsOf } from "./chatRows";
import {
  AttachmentDraftStrip,
  MessageAttachments,
  PendingAttachments,
  useAttachmentDrafts,
} from "./chatAttachments";
import { useChatDraft } from "./chatDrafts";
import { useChatExternalContext } from "./useChatExternalContext";
import {
  ChatReplyChip,
  ChatReplyQuote,
  useChatReplyMention,
  useChatReplyTap,
  useChatRowTap,
} from "./chatReplies";
import { chatJumpAtom } from "./chatSearchState";
import { ScheduleCardRow, ScheduleRunFoldedRow, ScheduleRunInlineLine } from "./chatScheduleCard";
import {
  CHAT_COMPOSER_KEYBOARD_GAP,
  CHAT_LANDING_FALLBACK_MS,
  CHAT_LIST_END_GAP,
  chatComposerInsetEstimate,
  chatListLanded,
} from "./chatLanding";
import { useChatTopInset } from "./chatTopInset";

// Registers the list with the screen's header, as the thread feed's scroll view does.
function ChatScrollView(props: ComponentPropsWithRef<typeof Animated.ScrollView>) {
  return (
    <NativeScrollViewMarker style={{ flex: 1 }}>
      <Animated.ScrollView {...props} />
    </NativeScrollViewMarker>
  );
}

function MessageRow(props: {
  readonly row: Extract<Row, { kind: "message" }>;
  readonly selfId: string | null;
  readonly isExternal: (userId: string) => boolean | undefined;
  readonly summary: ChatConversationSummary;
  readonly bots: ReadonlyArray<ChatBot>;
  readonly messages: ReadonlyMap<number, ChatMessage>;
  readonly notices: ReadonlyArray<RelayChatConversations.ChatBotMentionNotice>;
  readonly onEdit: (message: ChatMessage) => void;
  /** The composer answers it. */
  readonly replying: boolean;
  readonly onTap: (message: ChatMessage) => void;
  /** fwai: a scheduled run shown in place, folded from `lead` or in full. */
  readonly scheduleRun?: { readonly lead?: React.ReactNode; readonly resolved: boolean };
}) {
  const m = useMessages();
  const { message, startsRun } = props.row;
  const onTap = () => props.onTap(message);
  const botTap = useChatRowTap(onTap);
  if (message.recalled !== undefined) {
    return <RecalledNote message={message} selfId={props.selfId} />;
  }
  const notices =
    props.notices.length > 0 ? (
      <BotMentionNotices summary={props.summary} notices={props.notices} />
    ) : null;
  if (message.authorKind === "bot") {
    return (
      <View>
        <MessageActionsMenu
          summary={props.summary}
          message={message}
          selfId={props.selfId}
          onEdit={props.onEdit}
          replying={props.replying}
          onTap={botTap.press}
        >
          <BotReplyRow
            summary={props.summary}
            message={message}
            messages={props.messages}
            onInnerPress={botTap.innerPress}
            {...(props.scheduleRun?.lead === undefined
              ? {}
              : { lead: props.scheduleRun.lead, hideTrigger: true })}
            resolved={props.scheduleRun?.resolved === true}
          />
        </MessageActionsMenu>
        {notices !== null ? (
          <View style={{ paddingLeft: CHAT_CONTENT_INSET }}>{notices}</View>
        ) : null}
      </View>
    );
  }
  const mine = message.authorKind === "user" && message.authorId === props.selfId;
  const name =
    mine && message.authorUsername === null
      ? m(CHAT_COPY.you)
      : chatPersonName(message.authorUsername, m);
  const text = message.body.trim() !== "";
  return (
    <View>
      <MessageActionsMenu
        summary={props.summary}
        message={message}
        selfId={props.selfId}
        onEdit={props.onEdit}
        replying={props.replying}
        onTap={onTap}
      >
        <ChatRowLayout
          startsRun={startsRun}
          at={message.createdAt}
          avatar={<ChatAvatar userId={message.authorId} name={name} />}
          author={
            <>
              <ChatAuthorName>{name}</ChatAuthorName>
              {!mine && props.isExternal(message.authorId) === true ? (
                <ChatBadge tone="warning" label={m(CHAT_COPY.external)} />
              ) : null}
            </>
          }
        >
          {message.replyToSeq !== null ? (
            <ChatReplyQuote
              summary={props.summary}
              seq={message.replyToSeq}
              messages={props.messages}
              bots={props.bots}
            />
          ) : null}
          {text ? (
            <ChatMessageText
              summary={props.summary}
              message={message}
              bots={props.bots}
              selfId={props.selfId}
            />
          ) : null}
          {message.attachments !== undefined ? (
            <View className={text ? "pt-1.5" : ""}>
              <MessageAttachments
                conversationId={props.summary.id}
                seq={message.seq}
                attachments={message.attachments}
                mine={false}
              />
            </View>
          ) : null}
        </ChatRowLayout>
      </MessageActionsMenu>
      {notices !== null ? <View style={{ paddingLeft: CHAT_CONTENT_INSET }}>{notices}</View> : null}
    </View>
  );
}

/** fwai: the sender's note under a scheduled task's card, when an AI its run named did not run. */
function ScheduleCardNotices(props: {
  readonly summary: ChatConversationSummary;
  readonly notices: ReadonlyArray<RelayChatConversations.ChatBotMentionNotice>;
}) {
  if (props.notices.length === 0) return null;
  return (
    <View style={{ paddingLeft: CHAT_CONTENT_INSET }}>
      <BotMentionNotices summary={props.summary} notices={props.notices} />
    </View>
  );
}

/** Where a row's text starts: the menu's padding, the avatar column and the gap. */
const CHAT_CONTENT_INSET = 8 + CHAT_AVATAR_COLUMN + 10;

/** The status line under an unsent message is one line tall: its touch area is taller. */
const PENDING_STATUS_HIT_SLOP = { top: 12, bottom: 12, left: 8, right: 8 };

function PendingRow(props: {
  readonly conversationId: string;
  readonly kind: ChatConversationSummary["kind"];
  readonly pending: RelayChatConversations.ChatPendingMessage;
  readonly startsRun: boolean;
  readonly selfId: string | null;
  readonly selfName: string;
}) {
  const m = useMessages();
  const retry = useAtomCommand(chat.retry, { reportFailure: false });
  const discard = useAtomCommand(chat.discard, { reportFailure: false });
  const { pending } = props;
  const input = { conversationId: props.conversationId, clientMessageId: pending.clientMessageId };
  const context = useChatExternalContext(props.kind, pending.failure === "external_not_allowed");
  // One that went out without an answer may be in the conversation already: asked first.
  const discardNow = () =>
    pending.maybeSent === true
      ? Alert.alert(m(CHAT_COPY.discardMaybeSentTitle), m(CHAT_COPY.discardMaybeSentDetail), [
          { text: m(CHAT_COPY.cancel), style: "cancel" },
          {
            text: m(CHAT_COPY.discard),
            style: "destructive",
            onPress: () => void discard(input),
          },
        ])
      : void discard(input);
  return (
    <View className="px-2 py-1" style={{ marginTop: props.startsRun ? 10 : 0 }}>
      <ChatRowLayout
        startsRun={props.startsRun}
        at={pending.createdAt}
        avatar={<ChatAvatar userId={props.selfId ?? ""} name={props.selfName} />}
        author={<ChatAuthorName>{props.selfName}</ChatAuthorName>}
      >
        {pending.body.trim() !== "" ? (
          <Text
            selectable={false}
            textRole="body"
            className="text-foreground"
            style={
              pending.status === "sending" || pending.status === "waiting"
                ? { opacity: 0.6 }
                : undefined
            }
          >
            {pending.body}
          </Text>
        ) : null}
        {pending.attachments !== undefined ? (
          <View className="items-start pt-1.5">
            <PendingAttachments attachments={pending.attachments} />
          </View>
        ) : null}
        {pending.status === "failed" ? (
          <Pressable
            accessibilityRole="button"
            onPress={() =>
              Alert.alert(
                m(CHAT_COPY.notSent),
                pending.failure === null ? undefined : chatFailureText(pending.failure, m, context),
                [
                  { text: m(CHAT_COPY.retry), onPress: () => void retry(input) },
                  { text: m(CHAT_COPY.discard), style: "destructive", onPress: discardNow },
                  { text: m(CHAT_COPY.cancel), style: "cancel" },
                ],
              )
            }
            hitSlop={PENDING_STATUS_HIT_SLOP}
            className="flex-row items-center gap-1 self-start pt-0.5"
          >
            <SymbolView
              name="exclamationmark.circle"
              size={13}
              tintColorClassName="accent-danger-foreground"
              type="monochrome"
            />
            <Text textRole="caption" className="text-danger-foreground">
              {m(CHAT_COPY.notSent)} · {m(CHAT_COPY.retry)}
            </Text>
          </Pressable>
        ) : pending.status === "waiting" ? (
          <Pressable
            accessibilityRole="button"
            onPress={() =>
              Alert.alert(m(CHAT_COPY.waitingToSend), undefined, [
                { text: m(CHAT_COPY.discard), style: "destructive", onPress: discardNow },
                { text: m(CHAT_COPY.cancel), style: "cancel" },
              ])
            }
            hitSlop={PENDING_STATUS_HIT_SLOP}
            className="flex-row items-center gap-1 self-start pt-0.5"
          >
            <SymbolView
              name="clock"
              size={12}
              tintColorClassName="accent-foreground-muted"
              type="monochrome"
            />
            <Text textRole="caption" className="text-foreground-muted">
              {m(CHAT_COPY.waitingToSend)}
            </Text>
          </Pressable>
        ) : pending.status === "sending" ? (
          <Text textRole="caption" className="pt-0.5 text-foreground-muted">
            {m(CHAT_COPY.sending)}
          </Text>
        ) : null}
      </ChatRowLayout>
    </View>
  );
}

/** AIs, then group members to @ mention, above the composer; never yourself. */
function MentionPicker(props: {
  readonly members: ReadonlyArray<ChatMentionCandidate>;
  readonly onPick: (member: ChatMentionCandidate) => void;
  readonly botStatus: (botId: string) => string;
}) {
  const m = useMessages();
  const chrome = useComposerChrome();
  return (
    <View className="mb-2">
      <ComposerSurface
        animateLayout={false}
        style={{ borderRadius: chrome.borderRadius, borderCurve: "circular", maxHeight: 240 }}
      >
        <ScrollView keyboardShouldPersistTaps="always" contentContainerClassName="py-1.5">
          {props.members.length === 0 ? (
            <Text textRole="footnote" className="px-4 py-3 text-foreground-muted">
              {m(CHAT_COPY.noOneToMention)}
            </Text>
          ) : (
            props.members.map((member, index) => {
              const bot = member.kind === "bot";
              const firstOfKind = index === 0 || (props.members[index - 1]!.kind === "bot") !== bot;
              const disabled = member.disabled === true;
              const status = bot ? props.botStatus(member.userId) : "";
              return (
                <View key={`${member.kind ?? "user"}:${member.userId}`}>
                  {firstOfKind ? (
                    <Text
                      textRole="caption"
                      className="px-4 pt-1.5 pb-0.5 font-t3-medium text-foreground-muted"
                    >
                      {m(bot ? CHAT_BOT_COPY.ais : CHAT_COPY.members)}
                    </Text>
                  ) : null}
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`@${member.username}`}
                    accessibilityState={{ disabled }}
                    disabled={disabled}
                    onPress={() => props.onPick(member)}
                    className="flex-row items-center gap-2.5 px-4 py-2 active:bg-subtle"
                    style={disabled ? { opacity: 0.45 } : undefined}
                  >
                    {bot ? (
                      <BotAvatar botId={member.userId} name={member.username} />
                    ) : (
                      <ChatAvatar userId={member.userId} name={member.username} />
                    )}
                    <Text
                      textRole="body"
                      numberOfLines={1}
                      className="min-w-0 flex-1 text-foreground"
                    >
                      {member.username}
                    </Text>
                    {status === "" ? null : (
                      <Text className="text-xs text-foreground-muted">{status}</Text>
                    )}
                  </Pressable>
                </View>
              );
            })
          )}
        </ScrollView>
      </ComposerSurface>
    </View>
  );
}

interface PillComposerProps {
  readonly conversationId: string;
  readonly kind: ChatConversationSummary["kind"];
  /** Groups only: the AIs and people the @ button and a typed `@` offer. */
  readonly mentionable?: ReadonlyArray<ChatMentionCandidate>;
  readonly botStatus?: (botId: string) => string;
  /** Groups only: the group's AIs are read from the relay, so `mentionable` lists them. */
  readonly botsReady?: boolean;
}

/** The composer, once the conversation's kept draft is read from the phone. */
function PillComposer(props: PillComposerProps) {
  const stored = useChatDraft(props.conversationId);
  if (stored.draft === undefined) return null;
  return (
    <PillComposerForm
      {...props}
      initial={stored.draft ?? EMPTY_CHAT_DRAFT}
      replyTo={stored.draft?.replyTo}
      replyMention={stored.draft?.replyMention}
      update={stored.update}
    />
  );
}

/** The pill composer: text, then a round send button that fills once there is something to send. */
function PillComposerForm(
  props: PillComposerProps & {
    readonly initial: ChatDraft;
    /** The message this answers, as the kept draft holds it now (a message's menu sets it). */
    readonly replyTo: ChatDraftReply | undefined;
    readonly replyMention: ChatDraftReplyMention | undefined;
    readonly update: (change: (draft: ChatDraft) => ChatDraft) => void;
  },
) {
  const m = useMessages();
  const send = useAtomCommand(chat.send, { reportFailure: false });
  const files = useAttachmentDrafts(
    props.conversationId,
    props.initial.uploads.map((upload) => upload.attachment),
  );
  const [state, dispatch] = useReducer(composerDraftReducer, props.initial.text, (text) => ({
    ...EMPTY_COMPOSER_DRAFT,
    text,
    caret: text.length,
  }));
  // When each upload was made: a kept draft drops it before the relay does.
  const uploadedAt = useRef(
    new Map(props.initial.uploads.map((upload) => [upload.attachment.id, upload.uploadedAt])),
  );
  const ready = files.drafts.flatMap((item) => (item.attachment === null ? [] : [item.attachment]));
  const readyKey = ready.map((attachment) => attachment.id).join(",");
  const members = props.mentionable ?? [];
  const keep = useEffectEvent((text: string, readyIds: string) => {
    const now = Date.now();
    const uploads = ready
      .filter((attachment) => readyIds.split(",").includes(attachment.id))
      .map((attachment) => {
        const at = uploadedAt.current.get(attachment.id) ?? now;
        uploadedAt.current.set(attachment.id, at);
        return { attachment, uploadedAt: at };
      });
    props.update((current) => ({ ...chatDraftWithText(current, text, members), uploads }));
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the draft on the phone as it changes, as a thread's composer does
  useEffect(() => keep(state.text, readyKey), [state.text, readyKey]);
  const { text: draft, caret, selection } = state;
  const canSend = !files.uploading && (draft.trim().length > 0 || files.ready);
  const group = props.mentionable !== undefined;
  useChatReplyMention({
    conversationId: props.conversationId,
    replyTo: props.replyTo,
    replyMention: props.replyMention,
    text: draft,
    caret,
    candidates: members,
    ready: !group || props.botsReady === true,
    onChange: (next) => {
      dispatch({ type: "insert", text: next.text, caret: next.caret });
      props.update((current) => chatDraftWithText(current, next.text, members, next.mention));
    },
  });
  const placeholder = m(group ? CHAT_COPY.groupComposerPlaceholder : CHAT_COPY.composerPlaceholder);
  const query = group ? chatMentionQueryAt(draft, caret) : null;
  const pickerOpen = query !== null && state.dismissed !== composerDraftKey(state);
  const matches = query === null ? [] : chatMentionMatches(members, query.text);
  const { controlSize } = useComposerChrome();
  const submit = () => {
    const body = draft.trim();
    if (!canSend) return;
    const mentions = chatMentionsIn(body, members);
    const attachments = files.take();
    const replyToSeq = props.replyTo?.seq;
    dispatch({ type: "clear" });
    props.update(({ replyTo: _sent, replyMention: _named, ...rest }) => rest);
    void send({
      conversationId: props.conversationId,
      body,
      ...(mentions.length > 0 ? { mentions } : {}),
      ...(attachments.length > 0 ? { attachments } : {}),
      ...(replyToSeq === undefined ? {} : { replyToSeq }),
    });
  };
  const onChangeText = (text: string) => dispatch({ type: "change", text });
  const pick = (member: ChatMentionCandidate) => {
    if (query === null) return;
    const next = chatInsertMention(draft, caret, query, member.username);
    dispatch({ type: "insert", text: next.text, caret: next.caret });
  };
  const toggleButton = () => {
    if (pickerOpen) {
      dispatch({ type: "dismiss" });
      return;
    }
    const before = draft.slice(0, caret);
    const insert = before.length === 0 || /\s$/u.test(before) ? "@" : " @";
    dispatch({
      type: "insert",
      text: before + insert + draft.slice(caret),
      caret: caret + insert.length,
    });
  };
  return (
    <View>
      {pickerOpen ? (
        <MentionPicker members={matches} onPick={pick} botStatus={props.botStatus ?? (() => "")} />
      ) : null}
      {props.replyTo !== undefined ? (
        <ChatReplyChip
          conversationId={props.conversationId}
          reply={props.replyTo}
          onCancel={() => props.update(({ replyTo: _dropped, ...rest }) => rest)}
        />
      ) : null}
      <AttachmentDraftStrip kind={props.kind} drafts={files.drafts} onRemove={files.remove} />
      <ChatComposerPill
        value={draft}
        onChangeText={onChangeText}
        {...(selection === undefined ? {} : { selection })}
        onSelectionChange={(next) => dispatch({ type: "select", caret: next.end })}
        placeholder={placeholder}
        {...(props.mentionable === undefined ? {} : { mentionable: props.mentionable })}
        leading={
          <>
            <ComposerAttachmentButton
              size={controlSize}
              supportsFiles
              onPickMedia={files.choosePhotos}
              onPickFiles={files.chooseFiles}
            />
            {group ? (
              <ComposerInlineControl
                size={controlSize}
                label={m(CHAT_COPY.mention)}
                iconOnly
                showChevron={false}
                selected={pickerOpen}
                onPress={toggleButton}
                renderIcon={(iconSize) => (
                  <Text
                    className={
                      pickerOpen
                        ? "font-t3-medium text-foreground"
                        : "font-t3-medium text-foreground-muted"
                    }
                    style={{ fontSize: iconSize, lineHeight: iconSize + 2 }}
                  >
                    @
                  </Text>
                )}
              />
            ) : null}
          </>
        }
        sendLabel={m(CHAT_COPY.send)}
        sendIcon="arrow.up"
        canSend={canSend}
        onSend={submit}
      />
    </View>
  );
}

function ReadonlyBar(props: {
  readonly summary: ChatConversationSummary;
  readonly peerId: string | null;
}) {
  const m = useMessages();
  const unblock = useAtomCommand(chat.unblock, { reportFailure: false });
  const reason = props.summary.readonlyReason;
  const context = useChatExternalContext(props.summary.kind, reason === "external_not_allowed");
  return (
    <ReadOnlyComposerBar>
      <Text textRole="footnote" className="min-w-0 flex-1 text-foreground-muted">
        {reason === null ? m(CHAT_COPY.conversationMissing) : chatReadonlyText(reason, m, context)}
      </Text>
      {reason === "blocked" && props.peerId !== null ? (
        <Button
          label={m(CHAT_COPY.unblock)}
          onPress={() => void unblock(props.peerId!).then(reportChatResult)}
        />
      ) : null}
    </ReadOnlyComposerBar>
  );
}

/** Marks the newest message read while this screen is focused and the app is active. */
function useMarkRead(conversationId: string, newestSeq: number, lastReadSeq: number) {
  const focused = useIsFocused();
  const markRead = useAtomCommand(chat.markRead, { reportFailure: false });
  const mark = useEffectEvent(() => {
    if (!focused || newestSeq <= lastReadSeq || AppState.currentState !== "active") return;
    void markRead({ conversationId, seq: newestSeq });
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the relay what the person has seen when messages arrive or the app comes back
  useEffect(() => {
    mark();
    const subscription = AppState.addEventListener("change", mark);
    return () => subscription.remove();
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- a newer message, a read or focus re-checks at once
  }, [focused, newestSeq, lastReadSeq]);
}

const FOCUS_MS = 2500;

/**
 * Shows a search hit picked for this conversation: loads it with its neighbours, scrolls the list
 * to it once it is a row, and marks it for a moment. Returns the marked seq.
 */
function useSearchJump(
  conversationId: string,
  rows: ReadonlyArray<Row>,
  listRef: { readonly current: LegendListRef | null },
  /** fwai: opens a run its card holds but does not list. */
  openRun: (scheduleId: string, seq: number) => void,
  /** fwai: the task of a run with no card to land on, as every run of it is resolved. */
  cardlessTask: (seq: number) => string | undefined,
  /** fwai: opens a run folded in place where it is. */
  expandRun: (seq: number) => void,
): number | null {
  const [jump, setJump] = useAtom(chatJumpAtom);
  const jumpTo = useAtomCommand(chat.jumpTo, { reportFailure: false });
  const [focus, setFocus] = useState<{ readonly seq: number; readonly at: number } | null>(null);
  const target = jump !== null && jump.conversationId === conversationId ? jump : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the hit's page from the relay, then hands it to the scroll below
  useEffect(() => {
    if (target === null) return;
    setJump(null);
    void jumpTo({ conversationId, seq: target.seq }).then(() =>
      setFocus({ seq: target.seq, at: target.at }),
    );
  }, [target, conversationId, jumpTo, setJump]);
  const index = focus === null ? -1 : rowIndexOf(rows, focus.seq);
  const held = rows[index];
  const hiddenTask =
    focus !== null && held?.kind === "schedule" && chatScheduleRunHidden(held.card, focus.seq)
      ? held.card.scheduleId
      : null;
  const cardless = focus === null ? undefined : cardlessTask(focus.seq);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls the native list to the marked message once it is a row, and unmarks it later
  useEffect(() => {
    if (focus === null) return;
    if (cardless !== undefined) {
      openRun(cardless, focus.seq);
    } else {
      if (index === -1) return;
      void listRef.current?.scrollToIndex({ index, viewPosition: 0.5, animated: true });
      if (hiddenTask !== null) openRun(hiddenTask, focus.seq);
      if (held?.kind === "scheduleRun" && held.display === "inline") expandRun(focus.seq);
    }
    const timer = setTimeout(() => setFocus(null), FOCUS_MS);
    return () => clearTimeout(timer);
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- once per hit, when its row first appears
  }, [focus, index === -1, cardless === undefined]);
  const row = rows[index];
  return row?.kind === "schedule" ? row.message.seq : (focus?.seq ?? null);
}

function Conversation(props: { readonly summary: ChatConversationSummary }) {
  const m = useMessages();
  const navigation = useNavigation();
  const selfId = useChatSelfId();
  // The iOS header floats over the list; Android's bar sits above it.
  const { topInset, measured: topInsetMeasured } = useChatTopInset();
  const bottomInset = useComposerBottomInset();
  // The open keyboard covers the bottom inset; the composer keeps a small gap above it.
  const keyboardOffset = Math.max(0, bottomInset - CHAT_COMPOSER_KEYBOARD_GAP);
  // The composer's room is the scroll view's own end inset, as in the thread feed: a padded
  // content end disagrees with the native maximum offset and the list overshoots, then bounces.
  const contentInsetEndAdjustment = useSharedValue(chatComposerInsetEstimate(bottomInset));
  const onComposerAreaLayout = (event: LayoutChangeEvent) =>
    contentInsetEndAdjustment.set(event.nativeEvent.layout.height + CHAT_LIST_END_GAP);
  const window = useWindowDimensions();
  const [viewport, setViewport] = useState<{ width: number; height: number } | null>(null);
  const { summary } = props;
  const timeline = useAtomValue(chat.timelineAtom(summary.id));
  const loadOlder = useAtomCommand(chat.loadOlder, { reportFailure: false });
  const loadNewer = useAtomCommand(chat.loadNewer, { reportFailure: false });
  const leaveAround = useAtomCommand(chat.leaveAround, { reportFailure: false });
  const listRef = useRef<LegendListRef | null>(null);
  const peer = chatPeer(summary, selfId);
  const peerId = peer?.userId ?? null;
  const external = useIsExternal(peerId);
  const blocked = useIsBlocked(peerId);
  const contacts = useAtomValue(chat.contactsValueAtom);
  const isContact = contacts.contacts.some((contact) => contact.userId === peerId);
  const block = useAtomCommand(chat.block, { reportFailure: false });
  const unblock = useAtomCommand(chat.unblock, { reportFailure: false });
  const removeContact = useAtomCommand(chat.removeContact, { reportFailure: false });
  const setMuted = useAtomCommand(chat.setMuted, { reportFailure: false });
  useMarkRead(summary.id, timeline.messages.at(-1)?.seq ?? 0, summary.lastReadSeq);
  const title = chatConversationTitle(summary, selfId, m);
  const isGroup = summary.kind === "group";
  const checkExternal = useExternalCheck();
  // Only groups name outside members per message; a direct conversation's title already does.
  const isExternal = isGroup ? checkExternal : () => undefined;
  const members = chatActiveMembers(summary);
  const group = useAtomValue(chat.groupAtom(summary.id));
  const botCandidates = useBotMentionCandidates(summary);
  const liveBots = chatLiveBots(group.bots);
  const mentionable: ReadonlyArray<ChatMentionCandidate> = [
    ...botCandidates,
    ...members.flatMap((member) =>
      member.userId === selfId || member.username === null
        ? []
        : [{ userId: member.userId, username: member.username, kind: "user" as const }],
    ),
  ];
  const botStatus = (botId: string) => {
    const bot = group.bots.find((item) => item.id === botId);
    return bot === undefined || bot.status === "active" ? "" : chatBotStatusText(bot.status, m);
  };
  // A search hit older than the timeline shows in a window of its own until it reaches it.
  const { around } = timeline;
  const selfMember = summary.members.find((member) => member.userId === selfId);
  const failures = isGroup
    ? chatBotFailureNotices(
        group,
        selfId,
        selfMember?.state === "active" && summary.readonlyReason !== "dissolved",
      )
    : undefined;
  const bySeq = new Map(
    (around?.messages ?? timeline.messages).map((message) => [message.seq, message]),
  );
  const work = isGroup ? chatBotWorkDeliveries(group.deliveries, bySeq) : [];
  const offline = isGroup ? chatBotOfflineNotices(group, selfId) : undefined;
  const displayOf = chatScheduleDisplayOf(group.bots);
  const rows = rowsOf(timeline, work, selfId, failures, offline, summary.kind, displayOf);
  // Runs folded in place that the reader opened, on this screen only.
  const [expanded, setExpanded] = useState<ReadonlySet<number>>(() => new Set());
  const toggleRun = (seq: number) =>
    setExpanded((current) => {
      const next = new Set(current);
      if (!next.delete(seq)) next.add(seq);
      return next;
    });
  const expandRun = (seq: number) =>
    setExpanded((current) => (current.has(seq) ? current : new Set(current).add(seq)));
  const selfName = selfMember?.username ?? m(CHAT_COPY.you);
  const openScheduleRuns = (scheduleId: string, seq: number | null) =>
    navigation.navigate("ChatScheduleHistory", {
      conversationId: summary.id,
      scheduleId,
      ...(seq === null ? {} : { seq }),
    });
  // Folded again only while a jump is under way.
  const cardlessTask = (seq: number) =>
    chatFoldScheduleRuns(
      around?.messages ?? timeline.messages,
      isGroup && around === null,
      displayOf,
    ).hiddenScheduleOf.get(seq);
  const focusSeq = useSearchJump(
    summary.id,
    rows,
    listRef,
    openScheduleRuns,
    cardlessTask,
    expandRun,
  );
  // Hidden until it sits at its end, as rows measured during the initial scroll can leave it
  // short, and until the header's height is known, as content above the end moves with it.
  const [landed, setLanded] = useState(false);
  const [landingTimedOut, setLandingTimedOut] = useState(false);
  const settling = !landingTimedOut && ((rows.length > 0 && !landed) || !topInsetMeasured);
  const landingFallback = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reportMetrics = (ready: boolean) => {
    const state = listRef.current?.getState();
    if (state === undefined || landed || rows.length === 0) return;
    const searchWindow = around !== null;
    const { distanceFromEnd, isFollowingEnd } = state;
    if (chatListLanded({ ready, distanceFromEnd, isFollowingEnd, searchWindow })) setLanded(true);
  };
  const [listReady, setListReady] = useState(false);
  const handleMetricsChange = () => reportMetrics(listReady);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears the landing fallback timer when the conversation unmounts
  useEffect(
    () => () => {
      if (landingFallback.current !== null) clearTimeout(landingFallback.current);
    },
    [],
  );
  const attachList = (list: LegendListRef | null) => {
    listRef.current = list;
    const bottom = contentInsetEndAdjustment.get();
    if (list && bottom > 0) list.reportContentInset({ bottom });
  };
  const hasOlder = around?.hasOlder ?? timeline.hasOlder;
  const loadingOlder = around?.loading ?? timeline.loadingOlder;
  const [editing, setEditing] = useState<ChatMessage | null>(null);
  // The message as it is now: one recalled, or a conversation turned read-only, ends the edit.
  const editingMessage =
    editing === null || editing.conversationId !== summary.id || !summary.canSend
      ? null
      : (timeline.messages.find(
          (message) => message.seq === editing.seq && message.recalled === undefined,
        ) ?? null);
  const replyTap = useChatReplyTap(summary, group.bots, editingMessage !== null);
  const subtitle = isGroup
    ? liveBots.length > 0
      ? `${chatCopy.memberCount(members.length, m)} · ${chatBotCopy.aiCount(liveBots.length, m)}`
      : chatCopy.memberCount(members.length, m)
    : external === undefined
      ? m(CHAT_COPY.directMessage)
      : m(external ? CHAT_COPY.externalContact : CHAT_COPY.colleague);
  const confirm = (title: string, detail: string, label: string, run: () => Promise<unknown>) =>
    Alert.alert(title, detail, [
      { text: m(CHAT_COPY.cancel), style: "cancel" },
      { text: label, style: "destructive", onPress: () => void run() },
    ]);
  const searchItem = {
    id: "search",
    title: m(CHAT_SEARCH_COPY.searchConversation),
    icon: "magnifyingglass",
    onPress: () => navigation.navigate("ChatSearch", { conversationId: summary.id }),
  };
  // A group's search and details are in its bar; a direct conversation keeps them in this menu.
  const menuItems =
    peerId === null || isGroup
      ? []
      : [
          searchItem,
          {
            id: "mute",
            title: m(CHAT_COPY.mute),
            icon: "bell.slash",
            selected: summary.muted,
            onPress: () =>
              void setMuted({ conversationId: summary.id, muted: !summary.muted }).then(
                reportChatResult,
              ),
          },
          blocked
            ? {
                id: "unblock",
                title: m(CHAT_COPY.unblock),
                icon: "slash.circle",
                onPress: () => void unblock(peerId).then(reportChatResult),
              }
            : {
                id: "block",
                title: m(CHAT_COPY.block),
                icon: "slash.circle",
                destructive: true,
                onPress: () =>
                  confirm(
                    m(CHAT_COPY.blockConfirmTitle),
                    m(CHAT_COPY.blockConfirmDetail),
                    m(CHAT_COPY.block),
                    () => block(peerId).then(reportChatResult),
                  ),
              },
          ...(external === true && isContact
            ? [
                {
                  id: "remove",
                  title: m(CHAT_COPY.removeContact),
                  icon: "trash",
                  destructive: true,
                  onPress: () =>
                    confirm(
                      m(CHAT_COPY.removeContactConfirmTitle),
                      m(CHAT_COPY.removeContactConfirmDetail),
                      m(CHAT_COPY.removeContact),
                      () => removeContact(peerId).then(reportChatResult),
                    ),
                },
              ]
            : []),
        ];
  return (
    <View className="flex-1 bg-screen">
      <AppBar
        title={title}
        subtitle={subtitle}
        onBack={() => navigation.goBack()}
        actions={
          isGroup
            ? [
                {
                  accessibilityLabel: m(CHAT_SEARCH_COPY.searchConversation),
                  icon: "magnifyingglass" as const,
                  separateBackground: false,
                  onPress: () => navigation.navigate("ChatSearch", { conversationId: summary.id }),
                },
                {
                  accessibilityLabel: m(CHAT_COPY.groupInfo),
                  icon: "person.2" as const,
                  separateBackground: false,
                  onPress: () =>
                    navigation.navigate("ChatGroupInfo", { conversationId: summary.id }),
                },
              ]
            : undefined
        }
        menus={
          menuItems.length === 0
            ? []
            : [{ title: m(CHAT_COPY.details), icon: "ellipsis", items: menuItems }]
        }
      />
      {!timeline.loaded ? (
        // Blank until the first page, so a quick load never flashes a spinner.
        <View className="flex-1 items-center justify-center">
          {timeline.error._tag === "Some" ? (
            <ChatLoadFailed failed failedText={m(CHAT_COPY.loadFailed)} />
          ) : null}
        </View>
      ) : (
        <View
          className="flex-1"
          onLayout={(event) => {
            const { width, height } = event.nativeEvent.layout;
            setViewport({ width, height });
          }}
        >
          {/* oxlint-disable-next-line t3code/require-registered-list-scroll -- ChatScrollView registers it, passed through the iOS-only spread below as in the thread feed. */}
          <KeyboardAwareLegendList
            ref={attachList}
            {...(Platform.OS === "ios" ? { ScrollViewComponent: ChatScrollView } : {})}
            style={settling ? { flex: 1, opacity: 0 } : { flex: 1 }}
            // RN 0.81+ drops inset-area touches (facebook/react-native#54123).
            applyWorkaroundForContentInsetHitTestBug
            contentInsetEndAdjustment={contentInsetEndAdjustment}
            keyboardOffset={keyboardOffset}
            keyboardLiftBehavior="whenAtEnd"
            estimatedListSize={viewport ?? { width: window.width, height: window.height }}
            onReady={() => {
              setListReady(true);
              reportMetrics(true);
              landingFallback.current = setTimeout(
                () => setLandingTimedOut(true),
                CHAT_LANDING_FALLBACK_MS,
              );
            }}
            onLayout={handleMetricsChange}
            onItemSizeChanged={handleMetricsChange}
            onScroll={handleMetricsChange}
            scrollEventThrottle={16}
            data={rows}
            extraData={[
              selfId,
              group,
              timeline.botMentionNotices,
              focusSeq,
              replyTap.replyingTo,
              expanded,
            ]}
            keyExtractor={(row) =>
              row.kind === "message" || row.kind === "schedule" || row.kind === "scheduleRun"
                ? `m${row.message.seq}`
                : row.kind === "day"
                  ? `day${row.key}`
                  : row.kind === "system"
                    ? `s${row.messages[0]!.seq}`
                    : row.kind === "delivery"
                      ? `d${row.delivery.id}`
                      : row.kind === "failures"
                        ? `f${row.seq}`
                        : row.kind === "offline"
                          ? `o${row.seq}`
                          : row.kind === "expired"
                            ? `x${row.key}`
                            : `p${row.pending.clientMessageId}`
            }
            estimatedItemSize={64}
            // Manual, as the thread feed does: an automatic inset is lost when the list starts at
            // its end with fewer messages than fill the screen.
            contentInsetAdjustmentBehavior="never"
            initialScrollAtEnd={around === null}
            // A search window stays where it was read; new messages land in the timeline beside it.
            maintainScrollAtEnd={around === null}
            maintainVisibleContentPosition
            keyboardShouldPersistTaps="handled"
            keyboardDismissMode="interactive"
            contentContainerStyle={{ paddingHorizontal: 10, paddingTop: topInset + 16 }}
            onStartReached={() => {
              if (hasOlder && !loadingOlder) void loadOlder(summary.id);
            }}
            onEndReached={() => {
              if (around !== null && !around.loading) void loadNewer(summary.id);
            }}
            ListEmptyComponent={
              <Text textRole="footnote" className="py-10 text-center text-foreground-muted">
                {m(CHAT_COPY.noMessagesInConversation)}
              </Text>
            }
            renderItem={({ item }) =>
              item.kind === "message" || item.kind === "schedule" || item.kind === "scheduleRun" ? (
                // The run's room above stays outside the search mark, which covers the row only.
                <View
                  style={{
                    marginTop: item.startsRun && item.message.recalled === undefined ? 10 : 0,
                  }}
                >
                  <View className={item.message.seq === focusSeq ? "rounded-xl bg-warning" : ""}>
                    {item.kind === "schedule" ? (
                      <ScheduleCardRow
                        summary={summary}
                        message={item.message}
                        card={item.card}
                        onOpen={(seq) => openScheduleRuns(item.card.scheduleId, seq)}
                      />
                    ) : item.kind === "scheduleRun" &&
                      item.display === "inline" &&
                      !expanded.has(item.message.seq) ? (
                      <ScheduleRunFoldedRow
                        summary={summary}
                        message={item.message}
                        scheduleName={item.scheduleName}
                        onExpand={() => toggleRun(item.message.seq)}
                      />
                    ) : (
                      <MessageRow
                        row={
                          item.kind === "message"
                            ? item
                            : { kind: "message", message: item.message, startsRun: item.startsRun }
                        }
                        selfId={selfId}
                        isExternal={isExternal}
                        summary={summary}
                        bots={group.bots}
                        messages={bySeq}
                        notices={timeline.botMentionNotices.filter(
                          (notice) => notice.seq === item.message.seq,
                        )}
                        onEdit={setEditing}
                        // The search mark shows through while it lasts.
                        replying={
                          item.message.seq === replyTap.replyingTo && item.message.seq !== focusSeq
                        }
                        onTap={replyTap.tap}
                        {...(item.kind === "scheduleRun"
                          ? {
                              scheduleRun: {
                                resolved: item.message.botResolved !== undefined,
                                ...(item.display === "inline"
                                  ? {
                                      lead: (
                                        <ScheduleRunInlineLine
                                          run={item.message}
                                          scheduleName={item.scheduleName}
                                          expanded
                                          onToggle={() => toggleRun(item.message.seq)}
                                        />
                                      ),
                                    }
                                  : {}),
                              },
                            }
                          : {})}
                      />
                    )}
                    {item.kind === "schedule" ||
                    (item.kind === "scheduleRun" &&
                      item.display === "inline" &&
                      !expanded.has(item.message.seq)) ? (
                      <ScheduleCardNotices
                        summary={summary}
                        notices={timeline.botMentionNotices.filter(
                          (notice) => notice.seq === item.message.seq,
                        )}
                      />
                    ) : null}
                  </View>
                </View>
              ) : item.kind === "day" ? (
                <ChatDayRow at={item.at} />
              ) : item.kind === "system" ? (
                <ChatSystemRow messages={item.messages} selfId={selfId} />
              ) : item.kind === "expired" ? (
                <Text
                  textRole="footnote"
                  className="mx-6 my-3 rounded-lg bg-subtle px-3 py-1.5 text-center text-foreground-muted"
                >
                  {m(CHAT_COPY.expiredBanner)}
                </Text>
              ) : item.kind === "failures" ? (
                <View
                  className="px-2"
                  style={item.centered ? undefined : { paddingLeft: CHAT_CONTENT_INSET }}
                >
                  <BotFailureNotices
                    summary={summary}
                    notices={item.notices}
                    centered={item.centered}
                  />
                </View>
              ) : item.kind === "offline" ? (
                <View
                  className="px-2"
                  style={item.centered ? undefined : { paddingLeft: CHAT_CONTENT_INSET }}
                >
                  <BotOfflineNotices notices={item.notices} centered={item.centered} />
                </View>
              ) : item.kind === "delivery" ? (
                <View className="px-2 py-1" style={{ marginTop: 10 }}>
                  <BotDeliveryRow summary={summary} delivery={item.delivery} messages={bySeq} />
                </View>
              ) : (
                <PendingRow
                  conversationId={summary.id}
                  kind={summary.kind}
                  pending={item.pending}
                  startsRun={item.startsRun}
                  selfId={selfId}
                  selfName={selfName}
                />
              )
            }
          />
        </View>
      )}
      <KeyboardStickyView
        pointerEvents="box-none"
        style={{ position: "absolute", left: 0, right: 0, bottom: 0 }}
        offset={{ closed: 0, opened: keyboardOffset }}
      >
        <View
          className="mx-3"
          style={{ paddingBottom: bottomInset }}
          onLayout={onComposerAreaLayout}
        >
          {around !== null ? (
            <View className="items-center pb-2">
              <Button
                size="compact"
                icon="arrow.down"
                label={m(CHAT_SEARCH_COPY.backToLatest)}
                onPress={() => void leaveAround(summary.id)}
              />
            </View>
          ) : null}
          {editingMessage !== null ? (
            <EditPill
              key={editingMessage.seq}
              summary={summary}
              message={editingMessage}
              candidates={isGroup ? mentionable : EMPTY_CANDIDATES}
              onDone={() => setEditing(null)}
            />
          ) : null}
          {summary.canSend ? (
            <View style={editingMessage !== null ? { display: "none" } : undefined}>
              <PillComposer
                key={summary.id}
                conversationId={summary.id}
                kind={summary.kind}
                {...(isGroup ? { mentionable, botStatus, botsReady: group.loaded } : {})}
              />
            </View>
          ) : (
            <ReadonlyBar summary={summary} peerId={peerId} />
          )}
        </View>
      </KeyboardStickyView>
    </View>
  );
}

/** `chat/<id>`: one conversation with a round back button, a left title and a pill composer. */
export function ChatConversationScreen(
  props: StaticScreenProps<{ readonly conversationId: string }>,
) {
  const m = useMessages();
  const navigation = useNavigation();
  const summary = useAtomValue(chat.conversationAtom(props.route.params.conversationId));
  const list = useAtomValue(chat.conversationsValueAtom);
  if (summary === null) {
    return (
      <View className="flex-1 bg-screen">
        <AppBar title={m(CHAT_COPY.messagesTab)} onBack={() => navigation.goBack()} />
        <View className="flex-1 items-center justify-center">
          {list.loaded ? (
            <Text textRole="footnote" className="text-foreground-muted">
              {m(CHAT_COPY.conversationMissing)}
            </Text>
          ) : (
            <ChatLoadFailed
              failed={list.error._tag === "Some"}
              failedText={m(CHAT_COPY.conversationsFailed)}
            />
          )}
        </View>
      </View>
    );
  }
  // Keyed: drafts, attachments and scroll state belong to one conversation.
  return <Conversation key={summary.id} summary={summary} />;
}
