import { useAtom, useAtomValue } from "@effect/atom-react";
import {
  CHAT_BOT_COPY,
  CHAT_COPY,
  chatBotCopy,
  chatBotFailureNotices,
  chatBotOfflineNotices,
  chatBotStatusText,
  chatBotWorkDeliveries,
  chatConversationTitle,
  chatGroupAccess,
  chatGroupAllows,
  chatLiveBots,
  chatDraftWithText,
  chatInsertMention,
  chatMentionMatches,
  chatMentionQueryAt,
  chatMentionsIn,
  type ChatMentionCandidate,
  chatCopy,
  chatFailureText,
  chatPeer,
  chatPersonName,
  chatReadonlyText,
  chatSystemText,
  chatMessageRuns,
  chatFoldScheduleRuns,
  chatScheduleDisplayOf,
  type ChatScheduleFold,
  chatScheduleRunHidden,
  chatScheduleTaskCard,
  chatScheduleTimelineEntries,
  CHAT_SEARCH_COPY,
  type RelayChatConversations,
  EMPTY_CHAT_DRAFT,
  type ChatDraft,
  type ChatDraftReply,
  type ChatDraftReplyMention,
} from "@t3tools/client-runtime/state/chat";
import type {
  ChatBot,
  ChatConversationSummary,
  ChatMention,
  ChatMessage,
} from "@t3tools/contracts";
import { useMessages } from "gt-react";
import {
  ArrowDownIcon,
  ArrowUpIcon,
  AtSignIcon,
  BanIcon,
  LockIcon,
  PanelRightIcon,
  SearchIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import { type MouseEvent, useEffect, useEffectEvent, useRef, useState } from "react";

import { isElectron } from "~/env";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import { cn } from "~/lib/utils";
import { chat } from "~/state/chat";
import { useAtomCommand } from "~/state/use-atom-command";
import { ComposerBanner } from "../../components/chat/ComposerBanner";
import { ComposerSurface } from "../../components/chat/ComposerSurface";
import { Button } from "../../components/ui/button";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { WorkspacePageHeader } from "../../components/WorkspacePageHeader";
import {
  ChatAvatar,
  ChatListPlaceholder,
  ExternalBadge,
  GroupAvatar,
  reportChatResult,
  useChatSelfId,
  useIsBlocked,
  useExternalCheck,
  useIsExternal,
} from "./chatPeople";
import { chatInviteAfterCreateAtom } from "./chatGroupState";
import { ChatComposerMain, ChatSendButton } from "./chatComposerParts";
import { ChatComposerDraft } from "./ChatComposerDraft";
import { useChatExternalContext } from "./useChatExternalContext";
import {
  AttachButton,
  AttachmentDraftStrip,
  MessageAttachments,
  PendingAttachments,
  useAttachmentDrafts,
} from "./FwaiChatAttachments";
import { useChatDraft } from "./chatDrafts";
import {
  ChatReplyChip,
  ChatReplyQuote,
  useChatReplyMention,
  useChatReplyTap,
} from "./FwaiChatReplies";
import { chatJumpAtom } from "./chatSearchState";
import { ConversationSearchCard } from "./FwaiChatSearch";
import { ChatConfirmDialog } from "./FwaiChatDialogs";
import { GroupDetailsCard } from "./FwaiChatGroupDetails";
import { MuteRow } from "./FwaiChatMuteRow";
import { InviteContactsDialog } from "./FwaiChatGroupDialogs";
import { EditComposer, MessageActionsMenu, RecalledNote } from "./FwaiChatMessageActions";
import {
  ChatAuthorName,
  ChatDayDivider,
  ChatEditedMark,
  ChatMessageLayout,
  ChatMessageText,
} from "./FwaiChatMessageRow";
import {
  BotAvatar,
  BotDeliveries,
  BotFailureNotices,
  BotMentionNotices,
  BotOfflineNotices,
  BotReplyRow,
  useBotMentionCandidates,
  useChatGroupBots,
} from "./FwaiChatBots";
import {
  ScheduleCardRow,
  ScheduleRunFoldedRow,
  ScheduleRunInlineLine,
  ScheduleRunsDialog,
  type ScheduleRunsOpen,
} from "./FwaiChatScheduleRuns";

/**
 * One message. A person's or an AI's message is a row with an avatar and author line when it
 * starts a run; system messages and recall notes read as centred notes.
 */
function MessageRow(props: {
  readonly summary: ChatConversationSummary;
  readonly message: ChatMessage;
  readonly startsRun: boolean;
  readonly selfId: string | null;
  readonly isExternal: (userId: string) => boolean | undefined;
  readonly bots: ReadonlyArray<ChatBot>;
  readonly messages: ReadonlyMap<number, ChatMessage>;
  readonly notices: ReadonlyArray<RelayChatConversations.ChatBotMentionNotice>;
  readonly focused: boolean;
  /** The composer answers it. */
  readonly replying: boolean;
  readonly onTap: (message: ChatMessage, event: MouseEvent<HTMLElement>) => void;
  readonly onEdit: (message: ChatMessage) => void;
  /** fwai: a scheduled run shown in place, folded from `lead` or in full. */
  readonly scheduleRun?: { readonly lead?: React.ReactNode; readonly resolved: boolean };
}) {
  const m = useMessages();
  const { message } = props;
  const onClick = (event: MouseEvent<HTMLElement>) => props.onTap(message, event);
  if (message.recalled !== undefined) {
    return <RecalledNote message={message} selfId={props.selfId} />;
  }
  const actions = (
    <MessageActionsMenu
      summary={props.summary}
      message={message}
      selfId={props.selfId}
      onEdit={props.onEdit}
    />
  );
  const notices =
    props.notices.length > 0 ? (
      <BotMentionNotices summary={props.summary} notices={props.notices} />
    ) : null;
  if (message.authorKind === "bot") {
    return (
      <>
        <BotReplyRow
          summary={props.summary}
          message={message}
          messages={props.messages}
          actions={actions}
          focused={props.focused}
          replying={props.replying}
          onClick={onClick}
          {...(props.scheduleRun?.lead === undefined
            ? {}
            : { lead: props.scheduleRun.lead, hideTrigger: true })}
          resolved={props.scheduleRun?.resolved === true}
        />
        {notices !== null ? <div className="pl-11">{notices}</div> : null}
      </>
    );
  }
  const mine = message.authorKind === "user" && message.authorId === props.selfId;
  const name =
    mine && message.authorUsername === null
      ? m(CHAT_COPY.you)
      : chatPersonName(message.authorUsername, m);
  const text = message.body.trim() !== "";
  return (
    <ChatMessageLayout
      startsRun={props.startsRun}
      at={message.createdAt}
      avatar={<ChatAvatar userId={message.authorId} name={name} size="row" />}
      author={
        <>
          <ChatAuthorName>{name}</ChatAuthorName>
          {!mine && props.isExternal(message.authorId) === true ? <ExternalBadge /> : null}
        </>
      }
      actions={actions}
      focused={props.focused}
      replying={props.replying}
      onClick={onClick}
      data-chat-message={message.seq}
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
        <div className={text ? "mt-1.5" : "mt-0.5"}>
          <MessageAttachments
            conversationId={props.summary.id}
            seq={message.seq}
            attachments={message.attachments}
            mine={false}
          />
          {!text && message.editedAt !== undefined ? <ChatEditedMark /> : null}
        </div>
      ) : null}
      {notices}
    </ChatMessageLayout>
  );
}

/** System messages in a row, as one centred line. */
function SystemRow(props: {
  readonly messages: ReadonlyArray<ChatMessage>;
  readonly selfId: string | null;
}) {
  const m = useMessages();
  return (
    <p
      className="mt-3 self-center py-1 text-center text-xs text-balance text-muted-foreground"
      data-chat-seq={props.messages[0]!.seq}
      data-chat-system={props.messages.map((message) => message.seq).join(",")}
    >
      {props.messages
        .map((message) =>
          message.system === undefined
            ? message.body
            : chatSystemText(message.system, props.selfId, m),
        )
        .join(" · ")}
    </p>
  );
}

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
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const { pending } = props;
  const input = { conversationId: props.conversationId, clientMessageId: pending.clientMessageId };
  const context = useChatExternalContext(props.kind, pending.failure === "external_not_allowed");
  // One that went out without an answer may be in the conversation already: asked first.
  const onDiscard = () =>
    pending.maybeSent === true ? setConfirmDiscard(true) : void discard(input);
  const discardButton = (
    <Button size="micro" variant="ghost-muted" onClick={onDiscard}>
      {m(CHAT_COPY.discard)}
    </Button>
  );
  return (
    <ChatMessageLayout
      startsRun={props.startsRun}
      at={pending.createdAt}
      avatar={<ChatAvatar userId={props.selfId ?? ""} name={props.selfName} size="row" />}
      author={<ChatAuthorName>{props.selfName}</ChatAuthorName>}
      data-chat-pending={pending.status}
    >
      {pending.body.trim() !== "" ? (
        <div
          dir="auto"
          className={cn(
            "text-sm leading-normal whitespace-pre-wrap text-foreground wrap-anywhere",
            (pending.status === "sending" || pending.status === "waiting") && "opacity-60",
          )}
        >
          {pending.body}
        </div>
      ) : null}
      {pending.attachments !== undefined ? (
        <div className="mt-1.5">
          <PendingAttachments attachments={pending.attachments} />
        </div>
      ) : null}
      {pending.status === "sent" ? null : pending.status === "sending" ? (
        <p className="mt-0.5 text-xs text-muted-foreground">{m(CHAT_COPY.sending)}</p>
      ) : pending.status === "waiting" ? (
        <p className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
          <span className="text-muted-foreground">{m(CHAT_COPY.waitingToSend)}</span>
          {discardButton}
        </p>
      ) : (
        <p className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
          <span className="text-destructive">
            {m(CHAT_COPY.notSent)}
            {pending.failure !== null && pending.failure !== "failed"
              ? ` · ${chatFailureText(pending.failure, m, context)}`
              : null}
          </span>
          <Button size="micro" variant="outline" onClick={() => void retry(input)}>
            {m(CHAT_COPY.retry)}
          </Button>
          {discardButton}
        </p>
      )}
      {confirmDiscard ? (
        <ChatConfirmDialog
          title={m(CHAT_COPY.discardMaybeSentTitle)}
          detail={m(CHAT_COPY.discardMaybeSentDetail)}
          confirmLabel={m(CHAT_COPY.discard)}
          onConfirm={() => discard(input)}
          onClose={() => setConfirmDiscard(false)}
        />
      ) : null}
    </ChatMessageLayout>
  );
}

/**
 * Who a group message can mention: its AIs first (paused ones greyed), then active people other
 * than the sender, with a name.
 */
function useChatMentionCandidates(
  summary: ChatConversationSummary,
): ReadonlyArray<ChatMentionCandidate> {
  const selfId = useChatSelfId();
  const bots = useBotMentionCandidates(summary);
  if (summary.kind !== "group") return [];
  return [
    ...bots,
    ...summary.members.flatMap((member) =>
      member.state === "active" && member.userId !== selfId && member.username !== null
        ? [{ userId: member.userId, username: member.username, kind: "user" as const }]
        : [],
    ),
  ];
}

function MentionPicker(props: {
  readonly candidates: ReadonlyArray<ChatMentionCandidate>;
  readonly highlighted: number;
  readonly onPick: (candidate: ChatMentionCandidate) => void;
  readonly botStatus: (botId: string) => string;
}) {
  const m = useMessages();
  return (
    <div
      role="listbox"
      aria-label={m(CHAT_COPY.mention)}
      className="absolute inset-x-2 bottom-full z-20 mb-2 max-h-56 overflow-y-auto rounded-lg border border-border bg-popover p-1 text-sm text-popover-foreground shadow-md"
    >
      {props.candidates.length === 0 ? (
        <p className="px-2 py-1.5 text-muted-foreground">{m(CHAT_COPY.noOneToMention)}</p>
      ) : (
        props.candidates.map((candidate, index) => {
          const bot = candidate.kind === "bot";
          const status = bot ? props.botStatus(candidate.userId) : "";
          const firstOfKind = index === 0 || (props.candidates[index - 1]!.kind === "bot") !== bot;
          return (
            <div key={`${candidate.kind ?? "user"}:${candidate.userId}`}>
              {firstOfKind ? (
                <p className="px-2 pt-1.5 pb-1 text-xs text-muted-foreground">
                  {m(bot ? CHAT_BOT_COPY.ais : CHAT_COPY.members)}
                </p>
              ) : null}
              <button
                type="button"
                role="option"
                aria-selected={index === props.highlighted}
                aria-disabled={candidate.disabled === true}
                className={cn(
                  "flex min-h-8 w-full items-center gap-2 rounded-sm px-2 text-left text-sm outline-none",
                  index === props.highlighted ? "bg-accent" : "hover:bg-accent",
                  candidate.disabled === true && "cursor-not-allowed opacity-50",
                )}
                // Keeps the caret in the textarea.
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => {
                  if (candidate.disabled !== true) props.onPick(candidate);
                }}
              >
                {bot ? (
                  <BotAvatar botId={candidate.userId} name={candidate.username} size="sm" />
                ) : (
                  <ChatAvatar userId={candidate.userId} name={candidate.username} size="sm" />
                )}
                <span className="min-w-0 flex-1 truncate">{candidate.username}</span>
                {status === "" ? null : (
                  <span className="text-xs text-muted-foreground">{status}</span>
                )}
              </button>
            </div>
          );
        })
      )}
    </div>
  );
}

/** The composer, once the conversation's kept draft is read (a moment, from localStorage). */
function ChatComposer(props: { readonly summary: ChatConversationSummary }) {
  const stored = useChatDraft(props.summary.id);
  if (stored.draft === undefined) return null;
  return (
    <ChatComposerForm
      summary={props.summary}
      initial={stored.draft ?? EMPTY_CHAT_DRAFT}
      replyTo={stored.draft?.replyTo}
      replyMention={stored.draft?.replyMention}
      update={stored.update}
    />
  );
}

function ChatComposerForm(props: {
  readonly summary: ChatConversationSummary;
  readonly initial: ChatDraft;
  /** The message this answers, as the kept draft holds it now (a message's menu sets it). */
  readonly replyTo: ChatDraftReply | undefined;
  readonly replyMention: ChatDraftReplyMention | undefined;
  readonly update: (change: (draft: ChatDraft) => ChatDraft) => void;
}) {
  const m = useMessages();
  const selfId = useChatSelfId();
  const send = useAtomCommand(chat.send, { reportFailure: false });
  const files = useAttachmentDrafts(
    props.summary.id,
    props.initial.uploads.map((upload) => upload.attachment),
  );
  const [draft, setDraft] = useState(props.initial.text);
  // When each upload was made: a kept draft drops it before the relay does.
  const uploadedAt = useRef(
    new Map(props.initial.uploads.map((upload) => [upload.attachment.id, upload.uploadedAt])),
  );
  const ready = files.drafts.flatMap((item) => (item.attachment === null ? [] : [item.attachment]));
  const readyKey = ready.map((attachment) => attachment.id).join(",");
  const members = useChatMentionCandidates(props.summary);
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
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the draft in localStorage as it changes, as a thread's composer does
  useEffect(() => keep(draft, readyKey), [draft, readyKey]);
  const [caret, setCaret] = useState(0);
  const [highlighted, setHighlighted] = useState(0);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const groupBots = useChatGroupBots(props.summary);
  useChatReplyMention({
    conversationId: props.summary.id,
    replyTo: props.replyTo,
    replyMention: props.replyMention,
    text: draft,
    caret,
    candidates: members,
    ready: props.summary.kind !== "group" || groupBots.loaded,
    textareaRef,
    onChange: (next) => {
      setDraft(next.text);
      setCaret(next.caret);
      props.update((current) => chatDraftWithText(current, next.text, members, next.mention));
    },
  });
  const botStatus = (botId: string) => {
    const bot = groupBots.bots.find((item) => item.id === botId);
    return bot === undefined || bot.status === "active" ? "" : chatBotStatusText(bot.status, m);
  };
  const group = props.summary.kind === "group";
  const query = group ? chatMentionQueryAt(draft, caret) : null;
  const pickerOpen = query !== null && dismissed !== `${caret}:${draft}`;
  const matches = query === null ? [] : chatMentionMatches(members, query.text);
  const active = Math.min(highlighted, Math.max(0, matches.length - 1));
  const syncCaret = () => setCaret(textareaRef.current?.selectionStart ?? 0);
  const pick = (candidate: ChatMentionCandidate) => {
    if (query === null) return;
    const { text: next, caret: position } = chatInsertMention(
      draft,
      caret,
      query,
      candidate.username,
    );
    setDraft(next);
    setCaret(position);
    setHighlighted(0);
    const textarea = textareaRef.current;
    if (textarea !== null) {
      textarea.focus();
      queueMicrotask(() => textarea.setSelectionRange(position, position));
    }
  };
  const openPicker = () => {
    // Like mobile: the @ button closes a picker that is open.
    if (pickerOpen) {
      setDismissed(`${caret}:${draft}`);
      textareaRef.current?.focus();
      return;
    }
    const textarea = textareaRef.current;
    const at = textarea?.selectionStart ?? draft.length;
    const before = draft.slice(0, at);
    const insert = before.length === 0 || /\s$/.test(before) ? "@" : " @";
    const next = before + insert + draft.slice(at);
    setDraft(next);
    setCaret(at + insert.length);
    setDismissed(null);
    if (textarea !== null) {
      textarea.focus();
      queueMicrotask(() => textarea.setSelectionRange(at + insert.length, at + insert.length));
    }
  };
  const canSubmit = !files.uploading && (draft.trim().length > 0 || files.ready);
  const submit = () => {
    const body = draft.trim();
    if (!canSubmit) return;
    const mentions: ReadonlyArray<ChatMention> = chatMentionsIn(body, members);
    const attachments = files.take();
    const replyToSeq = props.replyTo?.seq;
    setDraft("");
    setCaret(0);
    props.update(({ replyTo: _sent, replyMention: _named, ...rest }) => rest);
    void send({
      conversationId: props.summary.id,
      body,
      ...(mentions.length > 0 ? { mentions } : {}),
      ...(attachments.length > 0 ? { attachments } : {}),
      ...(replyToSeq === undefined ? {} : { replyToSeq }),
    });
    textareaRef.current?.focus();
  };
  return (
    <ComposerSurface.Shell className="pointer-events-auto">
      <ComposerSurface.Host>
        <form
          className="relative z-10 flex flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
          onDragOver={(event) => {
            if (event.dataTransfer.types.includes("Files")) event.preventDefault();
          }}
          onDrop={(event) => {
            const dropped = [...event.dataTransfer.files];
            if (dropped.length === 0) return;
            event.preventDefault();
            files.add(dropped);
          }}
        >
          <ChatComposerMain
            above={
              <>
                {props.replyTo !== undefined ? (
                  <ChatReplyChip
                    conversationId={props.summary.id}
                    reply={props.replyTo}
                    onCancel={() => props.update(({ replyTo: _dropped, ...rest }) => rest)}
                  />
                ) : null}
                <AttachmentDraftStrip
                  kind={props.summary.kind}
                  drafts={files.drafts}
                  onRemove={files.remove}
                />
                {pickerOpen ? (
                  <MentionPicker
                    candidates={matches}
                    highlighted={active}
                    onPick={pick}
                    botStatus={botStatus}
                  />
                ) : null}
              </>
            }
            leading={<AttachButton onFiles={files.add} />}
            controls={
              group ? (
                <SharedTooltipTrigger
                  label={m(CHAT_COPY.mention)}
                  render={
                    <Button
                      type="button"
                      size="icon-sm"
                      variant="ghost"
                      aria-label={m(CHAT_COPY.mention)}
                      onPointerDown={(event) => event.preventDefault()}
                      onClick={openPicker}
                    />
                  }
                >
                  <AtSignIcon />
                </SharedTooltipTrigger>
              ) : null
            }
            send={
              <ChatSendButton label={m(CHAT_COPY.send)} disabled={!canSubmit}>
                <ArrowUpIcon className="size-4" />
              </ChatSendButton>
            }
            editor={
              <ChatComposerDraft
                textareaRef={textareaRef}
                candidates={members}
                rows={1}
                aria-label={m(CHAT_COPY.composerPlaceholder)}
                placeholder={
                  group
                    ? m(CHAT_COPY.groupComposerPlaceholder)
                    : chatCopy.messageTo(chatConversationTitle(props.summary, selfId, m), m)
                }
                value={draft}
                onChange={(event) => {
                  setDraft(event.target.value);
                  setCaret(event.target.selectionStart);
                  setHighlighted(0);
                }}
                onSelect={syncCaret}
                onPaste={(event) => {
                  const pasted = [...event.clipboardData.files];
                  if (pasted.length === 0) return;
                  event.preventDefault();
                  files.add(pasted);
                }}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                  if (pickerOpen && matches.length > 0) {
                    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                      event.preventDefault();
                      const step = event.key === "ArrowDown" ? 1 : matches.length - 1;
                      setHighlighted((active + step) % matches.length);
                      return;
                    }
                    if (event.key === "Enter" || event.key === "Tab") {
                      event.preventDefault();
                      if (matches[active]!.disabled !== true) pick(matches[active]!);
                      return;
                    }
                  }
                  if (pickerOpen && event.key === "Escape") {
                    event.preventDefault();
                    setDismissed(`${caret}:${draft}`);
                    return;
                  }
                  if (event.key === "Enter" && !event.shiftKey) {
                    event.preventDefault();
                    submit();
                  }
                }}
              />
            }
          />
        </form>
      </ComposerSurface.Host>
    </ComposerSurface.Shell>
  );
}

function ReadonlyNotice(props: {
  readonly summary: ChatConversationSummary;
  readonly peerId: string | null;
}) {
  const m = useMessages();
  const unblock = useAtomCommand(chat.unblock, { reportFailure: false });
  const reason = props.summary.readonlyReason;
  const context = useChatExternalContext(props.summary.kind, reason === "external_not_allowed");

  return (
    <ComposerBanner.Root
      detached
      density="comfortable"
      role="status"
      className="pointer-events-auto mx-auto w-full max-w-(--chat-content-max-width)"
    >
      <ComposerBanner.Row>
        <ComposerBanner.Icon>
          {reason === "blocked" ? <BanIcon /> : <LockIcon />}
        </ComposerBanner.Icon>
        <ComposerBanner.Content className="text-sm/5 text-muted-foreground">
          {reason === null
            ? m(CHAT_COPY.conversationMissing)
            : chatReadonlyText(reason, m, context)}
        </ComposerBanner.Content>
        {reason === "blocked" && props.peerId !== null ? (
          <ComposerBanner.Actions>
            <Button
              size="xs"
              variant="outline"
              onClick={() => void unblock(props.peerId!).then(reportChatResult)}
            >
              {m(CHAT_COPY.unblock)}
            </Button>
          </ComposerBanner.Actions>
        ) : null}
      </ComposerBanner.Row>
    </ComposerBanner.Root>
  );
}

/**
 * The floating card on the right: who this is, and block or delete the contact. Beside the
 * timeline on wide windows; over it, closable, on narrow ones.
 */
function PersonDetailsCard(props: {
  readonly summary: ChatConversationSummary;
  readonly onClose: () => void;
}) {
  const m = useMessages();
  const selfId = useChatSelfId();
  const peer = chatPeer(props.summary, selfId);
  const peerId = peer?.userId ?? null;
  const external = useIsExternal(peerId);
  const blocked = useIsBlocked(peerId);
  const contacts = useAtomValue(chat.contactsValueAtom);
  const isContact = contacts.contacts.some((contact) => contact.userId === peerId);
  const block = useAtomCommand(chat.block, { reportFailure: false });
  const unblock = useAtomCommand(chat.unblock, { reportFailure: false });
  const removeContact = useAtomCommand(chat.removeContact, { reportFailure: false });
  const [confirm, setConfirm] = useState<"block" | "remove" | null>(null);
  if (peer === undefined || peerId === null) return null;
  const name = chatPersonName(peer.username, m);
  return (
    <aside
      aria-label={m(CHAT_COPY.details)}
      className="absolute top-0 right-3 z-20 w-72 max-w-[calc(100%-1.5rem)] overflow-hidden rounded-2xl border border-border bg-card/95 text-sm shadow-lg backdrop-blur-md lg:shadow-none"
    >
      <div className="flex items-center gap-2.5 p-3">
        <ChatAvatar userId={peerId} name={name} size="md" />
        <div className="min-w-0 flex-1">
          <div className="truncate font-medium">{name}</div>
          <div className="truncate text-xs text-muted-foreground">
            {external === undefined
              ? m(CHAT_COPY.directMessage)
              : m(external ? CHAT_COPY.externalContact : CHAT_COPY.colleague)}
            {blocked ? ` · ${m(CHAT_COPY.blocked)}` : ""}
          </div>
        </div>
        <Button
          size="icon-xs"
          variant="ghost-muted"
          aria-label={m(CHAT_COPY.closeDetails)}
          onClick={props.onClose}
        >
          <XIcon />
        </Button>
      </div>
      <div className="flex flex-col border-t border-border p-1.5">
        <MuteRow summary={props.summary} />
        {blocked ? (
          <Button
            variant="ghost"
            className="justify-start"
            onClick={() => void unblock(peerId).then(reportChatResult)}
          >
            <BanIcon />
            {m(CHAT_COPY.unblock)}
          </Button>
        ) : (
          <Button variant="ghost" className="justify-start" onClick={() => setConfirm("block")}>
            <BanIcon />
            {m(CHAT_COPY.block)}
          </Button>
        )}
        {external === true && isContact ? (
          <Button
            variant="ghost-destructive"
            className="justify-start"
            onClick={() => setConfirm("remove")}
          >
            <Trash2Icon />
            {m(CHAT_COPY.removeContact)}
          </Button>
        ) : null}
      </div>
      {confirm === "block" ? (
        <ChatConfirmDialog
          title={m(CHAT_COPY.blockConfirmTitle)}
          detail={m(CHAT_COPY.blockConfirmDetail)}
          confirmLabel={m(CHAT_COPY.block)}
          onConfirm={() => block(peerId).then(reportChatResult)}
          onClose={() => setConfirm(null)}
        />
      ) : confirm === "remove" ? (
        <ChatConfirmDialog
          title={m(CHAT_COPY.removeContactConfirmTitle)}
          detail={m(CHAT_COPY.removeContactConfirmDetail)}
          confirmLabel={m(CHAT_COPY.removeContact)}
          onConfirm={() => removeContact(peerId).then(reportChatResult)}
          onClose={() => setConfirm(null)}
        />
      ) : null}
    </aside>
  );
}

/** Marks the newest message read while the page is visible and focused. */
function useMarkRead(conversationId: string, newestSeq: number, lastReadSeq: number) {
  const markRead = useAtomCommand(chat.markRead, { reportFailure: false });
  const mark = useEffectEvent(() => {
    if (newestSeq <= lastReadSeq) return;
    if (document.visibilityState !== "visible" || !document.hasFocus()) return;
    void markRead({ conversationId, seq: newestSeq });
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the relay what the person has seen when messages arrive or the window regains focus
  useEffect(() => {
    mark();
    window.addEventListener("focus", mark);
    document.addEventListener("visibilitychange", mark);
    return () => {
      window.removeEventListener("focus", mark);
      document.removeEventListener("visibilitychange", mark);
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- a newer message or read re-checks at once, not only on the next focus
  }, [newestSeq, lastReadSeq]);
}

const FOCUS_MS = 2500;

/**
 * Shows a search hit picked for this conversation: loads it with its neighbours, scrolls to it
 * once it renders (`shown` holds it) and marks it for a moment. Returns the marked seq.
 */
function useSearchJump(
  conversationId: string,
  shown: ReadonlyMap<number, ChatMessage>,
  /** fwai: a scheduled run with no row of its own lands on the card that holds it. */
  fold: ChatScheduleFold<ChatMessage>,
  /** fwai: opens such a run in full when its card does not list it. */
  openRun: (open: ScheduleRunsOpen) => void,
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
  const seq = focus === null ? null : (fold.heldBy.get(focus.seq) ?? focus.seq);
  const rendered = seq !== null && shown.has(seq);
  const card = seq === null ? undefined : fold.cards.get(seq);
  const hidden =
    focus !== null && card !== undefined && chatScheduleRunHidden(card, focus.seq)
      ? focus.seq
      : null;
  const hiddenTask = card?.scheduleId;
  const folded = focus !== null && fold.inPlace.get(focus.seq) === "inline" ? focus.seq : null;
  // A run of a task with every run resolved has no card to land on: it opens on its own.
  const cardless = focus === null ? undefined : fold.hiddenScheduleOf.get(focus.seq);
  if (focus !== null && cardless !== undefined) {
    setFocus(null);
    openRun({ scheduleId: cardless, seq: focus.seq });
  }
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls the DOM to the marked message once it renders, and unmarks it later
  useEffect(() => {
    if (focus === null || !rendered) return;
    const row = document.querySelector<HTMLElement>(`[data-chat-seq="${seq}"]`);
    // The wrapper is `display: contents` and has no box of its own to scroll to.
    (row?.firstElementChild ?? row)?.scrollIntoView({ block: "center" });
    if (hidden !== null && hiddenTask !== undefined) {
      openRun({ scheduleId: hiddenTask, seq: hidden });
    }
    if (folded !== null) expandRun(folded);
    const timer = setTimeout(() => setFocus(null), FOCUS_MS);
    return () => clearTimeout(timer);
  }, [focus, rendered, seq, hidden, hiddenTask, folded, openRun, expandRun]);
  return seq;
}

function Timeline(props: {
  readonly summary: ChatConversationSummary;
  readonly editing: boolean;
  readonly onEdit: (message: ChatMessage) => void;
}) {
  const m = useMessages();
  const selfId = useChatSelfId();
  const { summary } = props;
  const timeline = useAtomValue(chat.timelineAtom(summary.id));
  const checkExternal = useExternalCheck();
  // Only groups name outside members per message; a direct conversation's header already does.
  const isExternal = summary.kind === "group" ? checkExternal : () => undefined;
  const loadOlder = useAtomCommand(chat.loadOlder, { reportFailure: false });
  const loadNewer = useAtomCommand(chat.loadNewer, { reportFailure: false });
  useMarkRead(summary.id, timeline.messages.at(-1)?.seq ?? 0, summary.lastReadSeq);
  // A search hit older than the timeline shows in a window of its own until it reaches it.
  const { around } = timeline;
  const shown = around?.messages ?? timeline.messages;
  const hasOlder = around?.hasOlder ?? timeline.hasOlder;
  const loadingOlder = around?.loading ?? timeline.loadingOlder;
  const bySeq = new Map(shown.map((message) => [message.seq, message]));
  const groupState = useChatGroupBots(summary);
  const groupBots = groupState.bots;
  // a group's scheduled runs as each AI's owner chose; a search window shows every run.
  const folding = summary.kind === "group" && around === null;
  const fold = chatFoldScheduleRuns(shown, folding, chatScheduleDisplayOf(groupBots));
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
  const [runs, setRuns] = useState<ScheduleRunsOpen | null>(null);
  const runsCard = runs === null ? undefined : chatScheduleTaskCard(fold, runs.scheduleId);
  const openRun = runs?.seq == null ? undefined : bySeq.get(runs.seq);
  const runsShown =
    runs !== null &&
    folding &&
    (runs.seq === null
      ? runsCard !== undefined
      : openRun?.recalled === undefined && openRun !== undefined);
  // A run taken back goes back to the list, every run taken back or a search window opened
  // closes it; a later run opens nothing.
  if (runs !== null && !runsShown) {
    setRuns(runs.seq !== null && runsCard !== undefined ? { ...runs, seq: null } : null);
  }
  const runsName =
    runsCard?.scheduleName ??
    (openRun?.botRun?.trigger?.kind === "schedule" ? openRun.botRun.trigger.scheduleName : "");
  const focusSeq = useSearchJump(summary.id, bySeq, fold, setRuns, expandRun);
  const localHistory = useAtomValue(chat.localHistoryValueAtom);
  // Where the relay had dropped what this device missed; not in a search window.
  const gaps = new Set(around === null ? timeline.gapAt : []);
  const gapAtEnd = gaps.has(timeline.syncedSeq + 1);
  const selfMember = summary.members.find((member) => member.userId === selfId);
  const replyTap = useChatReplyTap(summary, groupBots, props.editing);
  const failureNotices =
    summary.kind === "group"
      ? chatBotFailureNotices(
          groupState,
          selfId,
          selfMember?.state === "active" && summary.readonlyReason !== "dissolved",
        )
      : null;
  const offlineNotices =
    summary.kind === "group" ? chatBotOfflineNotices(groupState, selfId) : null;
  // AI work shows between the messages and unsent ones, so those start a run of their own.
  const afterWork =
    summary.kind === "group" && chatBotWorkDeliveries(groupState.deliveries, bySeq).length > 0;
  const selfName = selfMember?.username ?? m(CHAT_COPY.you);
  // Unsent messages continue the reader's run like sent ones would.
  const pendingRuns = chatMessageRuns([
    ...(afterWork ? [] : shown.slice(-1)),
    ...timeline.pending.map((pending) => ({
      authorKind: "user" as const,
      authorId: selfId ?? "",
      createdAt: pending.createdAt,
    })),
  ]).slice(afterWork || shown.length === 0 ? 0 : 1);
  // Blank until the first page, so a quick load never flashes a spinner.
  if (!timeline.loaded && timeline.error._tag === "None") return <div className="flex-1" />;
  if (!timeline.loaded) {
    return (
      <ChatListPlaceholder
        loaded={false}
        failed={timeline.error._tag === "Some"}
        failedText={m(CHAT_COPY.loadFailed)}
        emptyText=""
        className="flex-1 items-center justify-center text-sm text-muted-foreground"
      />
    );
  }
  return (
    // Reversed, so the newest message stays in view as messages arrive without scroll code. The
    // auto margin keeps a short conversation at the top; `justify-end` would push a long one's
    // overflow below the bottom edge, where a reversed scroller cannot reach it.
    <div
      className="flex min-h-0 flex-1 flex-col-reverse overflow-y-auto scrollbar-gutter-both"
      data-chat-timeline=""
    >
      <div className="mx-auto mb-auto flex w-full max-w-(--chat-content-max-width) flex-col px-5 pt-4 pb-40">
        {hasOlder ? (
          <Button
            size="xs"
            variant="ghost-muted"
            // Not a scroll anchor: the page it loads goes in above, and the view stays put.
            className="self-center [overflow-anchor:none]"
            disabled={loadingOlder}
            onClick={() => void loadOlder(summary.id)}
          >
            {m(loadingOlder ? CHAT_COPY.loading : CHAT_COPY.loadEarlier)}
          </Button>
        ) : null}
        {localHistory.closedElsewhere ? (
          <ChatExpiredBanner text={m(CHAT_COPY.closedElsewhere)} />
        ) : null}
        {!hasOlder && around === null && timeline.expiredBefore !== null ? (
          <ChatExpiredBanner text={m(CHAT_COPY.expiredBanner)} />
        ) : null}
        {shown.length === 0 && timeline.pending.length === 0 ? (
          <p className="py-10 text-center text-sm text-muted-foreground">
            {m(CHAT_COPY.noMessagesInConversation)}
          </p>
        ) : null}
        {chatScheduleTimelineEntries(fold).map((entry) => {
          if (entry.kind === "day")
            return <ChatDayDivider key={`day:${entry.key}`} at={entry.at} />;
          if (entry.kind === "system") {
            const first = entry.messages[0]!.seq;
            return (
              <div key={first} className="contents">
                {gaps.has(first) ? <ChatExpiredBanner text={m(CHAT_COPY.expiredBanner)} /> : null}
                <SystemRow messages={entry.messages} selfId={selfId} />
                {entry.messages.map((message) => (
                  <div key={message.seq} className="contents">
                    <BotFailureNotices
                      summary={summary}
                      notices={failureNotices?.get(message.seq)}
                      centered
                    />
                    <BotOfflineNotices notices={offlineNotices?.get(message.seq)} centered />
                  </div>
                ))}
              </div>
            );
          }
          const { message } = entry;
          const notices = timeline.botMentionNotices.filter((notice) => notice.seq === message.seq);
          const focused = message.seq === focusSeq;
          const card = entry.kind === "schedule" ? entry.card : null;
          const folded =
            entry.kind === "scheduleRun" &&
            entry.display === "inline" &&
            !expanded.has(message.seq);
          return (
            <div
              key={message.seq}
              data-chat-seq={message.seq}
              data-chat-focused={focused ? "" : undefined}
              data-chat-schedule-card={card?.scheduleId}
              className="contents"
            >
              {gaps.has(message.seq) ? (
                <ChatExpiredBanner text={m(CHAT_COPY.expiredBanner)} />
              ) : null}
              {card !== null ? (
                <>
                  <ScheduleCardRow
                    summary={summary}
                    message={message}
                    card={card}
                    focused={focused}
                    onOpen={setRuns}
                  />
                  {notices.length > 0 ? (
                    <div className="pl-11">
                      <BotMentionNotices summary={summary} notices={notices} />
                    </div>
                  ) : null}
                </>
              ) : folded && entry.kind === "scheduleRun" ? (
                <>
                  <ScheduleRunFoldedRow
                    summary={summary}
                    message={message}
                    scheduleName={entry.scheduleName}
                    focused={focused}
                    onExpand={() => toggleRun(message.seq)}
                  />
                  {notices.length > 0 ? (
                    <div className="pl-11">
                      <BotMentionNotices summary={summary} notices={notices} />
                    </div>
                  ) : null}
                </>
              ) : (
                <MessageRow
                  summary={summary}
                  message={message}
                  startsRun={entry.startsRun}
                  selfId={selfId}
                  isExternal={isExternal}
                  bots={groupBots}
                  messages={bySeq}
                  notices={message.recalled === undefined ? notices : []}
                  focused={focused}
                  replying={message.seq === replyTap.replyingTo}
                  onTap={replyTap.tap}
                  onEdit={props.onEdit}
                  {...(entry.kind === "scheduleRun"
                    ? {
                        scheduleRun: {
                          resolved: message.botResolved !== undefined,
                          ...(entry.display === "inline"
                            ? {
                                lead: (
                                  <ScheduleRunInlineLine
                                    run={message}
                                    scheduleName={entry.scheduleName}
                                    expanded
                                    onToggle={() => toggleRun(message.seq)}
                                  />
                                ),
                              }
                            : {}),
                        },
                      }
                    : {})}
                />
              )}
              {message.recalled === undefined ? (
                <>
                  <BotFailureNotices summary={summary} notices={failureNotices?.get(message.seq)} />
                  <BotOfflineNotices notices={offlineNotices?.get(message.seq)} />
                </>
              ) : null}
            </div>
          );
        })}
        {around !== null ? (
          <Button
            size="xs"
            variant="ghost-muted"
            className="mt-3 self-center"
            disabled={around.loading}
            onClick={() => void loadNewer(summary.id)}
          >
            {m(CHAT_SEARCH_COPY.newerMessages)}
          </Button>
        ) : (
          <>
            {gapAtEnd ? <ChatExpiredBanner text={m(CHAT_COPY.expiredBanner)} /> : null}
            {summary.kind === "group" ? <BotDeliveries summary={summary} messages={bySeq} /> : null}
            {timeline.pending.map((pending, index) => (
              <PendingRow
                key={pending.clientMessageId}
                conversationId={summary.id}
                kind={summary.kind}
                pending={pending}
                startsRun={pendingRuns[index] ?? true}
                selfId={selfId}
                selfName={selfName}
              />
            ))}
          </>
        )}
      </div>
      {runs !== null && runsShown ? (
        <ScheduleRunsDialog
          summary={summary}
          open={runs}
          scheduleName={runsName}
          card={runsCard}
          messages={bySeq}
          hasOlder={hasOlder}
          loadingOlder={loadingOlder}
          onLoadOlder={() => void loadOlder(summary.id)}
          onOpen={setRuns}
          onClose={() => setRuns(null)}
        />
      ) : null}
    </div>
  );
}

/** fwai: messages this device does not have and the relay no longer keeps (plan §2.8). */
function ChatExpiredBanner(props: { readonly text: string }) {
  return (
    <p
      className="my-3 self-center rounded-md bg-muted px-3 py-1.5 text-center text-xs text-muted-foreground"
      data-chat-expired=""
    >
      {props.text}
    </p>
  );
}

/** `/chat/<id>`: one conversation with a breadcrumb header, the timeline and the composer. */
export function FwaiChatConversation(props: { readonly summary: ChatConversationSummary }) {
  const m = useMessages();
  const selfId = useChatSelfId();
  const { summary } = props;
  const wide = useMediaQuery("lg");
  // Unset follows the window: open beside the timeline when wide, closed when narrow.
  const [detailsChoice, setDetailsChoice] = useState<boolean | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  // One card at a time: search takes the details card's place while open.
  const detailsOpen = !searchOpen && (detailsChoice ?? wide);
  const cardOpen = detailsOpen || searchOpen;
  const leaveAround = useAtomCommand(chat.leaveAround, { reportFailure: false });
  const peer = chatPeer(summary, selfId);
  const peerExternal = useIsExternal(peer?.userId ?? null);
  const title = chatConversationTitle(summary, selfId, m);
  const group = summary.kind === "group";
  // The relay refuses invitations in a group the caller cannot send in.
  const canInvite =
    group &&
    summary.state === "active" &&
    summary.canSend &&
    chatGroupAllows(chatGroupAccess(summary, selfId), "chat.members.invite");
  // A group just made from "New group" opens its invite dialog once.
  const [inviteAfterCreate, setInviteAfterCreate] = useAtom(chatInviteAfterCreateAtom);
  const [inviteChoice, setInviteChoice] = useState(false);
  const inviteOpen = canInvite && (inviteChoice || inviteAfterCreate === summary.id);
  const closeInvite = () => {
    setInviteChoice(false);
    if (inviteAfterCreate === summary.id) setInviteAfterCreate(null);
  };
  const memberCount = summary.members.filter((member) => member.state === "active").length;
  const groupBots = useChatGroupBots(summary);
  const botCount = group ? chatLiveBots(groupBots.bots).length : 0;
  const mentionCandidates = useChatMentionCandidates(summary);
  const timeline = useAtomValue(chat.timelineAtom(summary.id));
  const [editing, setEditing] = useState<ChatMessage | null>(null);
  // The message as it is now: one recalled or from another conversation ends the edit.
  const editingMessage =
    editing === null || editing.conversationId !== summary.id || !summary.canSend
      ? null
      : (timeline.messages.find(
          (message) => message.seq === editing.seq && message.recalled === undefined,
        ) ?? null);
  return (
    <>
      <WorkspacePageHeader electron={isElectron} className="relative bg-background">
        <div className="flex min-w-0 flex-1 items-center gap-2" data-chat-header="">
          {group ? (
            <GroupAvatar conversationId={summary.id} title={title} size="sm" />
          ) : peer !== undefined ? (
            <ChatAvatar userId={peer.userId} name={title} size="sm" />
          ) : null}
          <h1 className="min-w-0 truncate text-sm font-medium text-foreground">{title}</h1>
          {!group && peerExternal === true ? <ExternalBadge /> : null}
          {group ? (
            <Button
              size="xs"
              variant="ghost-muted"
              aria-pressed={detailsOpen}
              onClick={() => {
                setSearchOpen(false);
                setDetailsChoice(!detailsOpen);
              }}
            >
              {chatCopy.memberCount(memberCount, m)}
              {botCount > 0 ? ` · ${chatBotCopy.aiCount(botCount, m)}` : ""}
            </Button>
          ) : null}
        </div>
        <SharedTooltipTrigger
          label={m(CHAT_SEARCH_COPY.searchConversation)}
          render={
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label={m(CHAT_SEARCH_COPY.searchConversation)}
              aria-pressed={searchOpen}
              onClick={() => setSearchOpen(!searchOpen)}
            />
          }
        >
          <SearchIcon />
        </SharedTooltipTrigger>
        {peer !== undefined || group ? (
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={m(CHAT_COPY.details)}
            aria-pressed={detailsOpen}
            onClick={() => {
              setSearchOpen(false);
              setDetailsChoice(!detailsOpen);
            }}
          >
            <PanelRightIcon />
          </Button>
        ) : null}
      </WorkspacePageHeader>
      <div
        data-fwai-content-pane=""
        className={cn("relative flex min-h-0 flex-1 flex-col", cardOpen && wide && "pr-76")}
      >
        <Timeline
          key={summary.id}
          summary={summary}
          editing={editingMessage !== null}
          onEdit={setEditing}
        />
        <div
          className={cn(
            "pointer-events-none absolute bottom-0 left-0 z-10 px-3 pb-3",
            // Clear of the details card, like the timeline's padding.
            cardOpen && wide ? "right-76" : "right-0",
          )}
          data-chat-composer-area=""
        >
          {timeline.around !== null ? (
            <div className="mb-2 flex justify-center">
              <Button
                size="sm"
                variant="outline"
                className="pointer-events-auto"
                onClick={() => void leaveAround(summary.id)}
              >
                <ArrowDownIcon />
                {m(CHAT_SEARCH_COPY.backToLatest)}
              </Button>
            </div>
          ) : null}
          {editingMessage !== null ? (
            <EditComposer
              key={`${summary.id}:${editingMessage.seq}`}
              summary={summary}
              message={editingMessage}
              candidates={mentionCandidates}
              onDone={() => setEditing(null)}
            />
          ) : null}
          {summary.canSend ? (
            <div className={cn("contents", editingMessage !== null && "hidden")}>
              <ChatComposer key={summary.id} summary={summary} />
            </div>
          ) : (
            <ReadonlyNotice summary={summary} peerId={peer?.userId ?? null} />
          )}
        </div>
      </div>
      {searchOpen ? (
        <div className="pointer-events-none absolute inset-x-0 top-(--workspace-topbar-height) bottom-0 *:pointer-events-auto">
          <ConversationSearchCard
            conversationId={summary.id}
            closeOnPick={!wide}
            onClose={() => setSearchOpen(false)}
          />
        </div>
      ) : detailsOpen ? (
        <div className="pointer-events-none absolute inset-x-0 top-(--workspace-topbar-height) bottom-0 *:pointer-events-auto">
          {group ? (
            <GroupDetailsCard
              summary={summary}
              onClose={() => setDetailsChoice(false)}
              onInvite={() => setInviteChoice(true)}
            />
          ) : (
            <PersonDetailsCard summary={summary} onClose={() => setDetailsChoice(false)} />
          )}
        </div>
      ) : null}
      {inviteOpen ? <InviteContactsDialog summary={summary} onClose={closeInvite} /> : null}
    </>
  );
}
