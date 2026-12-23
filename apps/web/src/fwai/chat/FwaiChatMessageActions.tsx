import {
  CHAT_COPY,
  CHAT_MESSAGE_ACTION_COPY,
  chatCanReply,
  chatFailureText,
  chatMentionsIn,
  chatMessageActions,
  chatRecallText,
  type ChatMentionCandidate,
} from "@t3tools/client-runtime/state/chat";
import type { ChatConversationSummary, ChatMessage } from "@t3tools/contracts";
import { useMessages } from "gt-react";
import {
  CheckIcon,
  EllipsisIcon,
  PencilIcon,
  ReplyIcon,
  Trash2Icon,
  Undo2Icon,
} from "lucide-react";
import { useRef, useState } from "react";

import { chat } from "~/state/chat";
import { useAtomCommand } from "~/state/use-atom-command";
import { ComposerBanner } from "../../components/chat/ComposerBanner";
import { ComposerSurface } from "../../components/chat/ComposerSurface";
import { Button } from "../../components/ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../../components/ui/menu";
import { ChatComposerMain, ChatSendButton } from "./chatComposerParts";
import { ChatComposerDraft } from "./ChatComposerDraft";
import { setChatDraftReply } from "./chatDrafts";
import { reportChatResult } from "./chatPeople";
import { chatDraftReplyOf } from "./FwaiChatReplies";
import { useChatGroupBots } from "./FwaiChatBots";
import { ChatConfirmDialog } from "./FwaiChatDialogs";

/** The note a message taken back leaves, centred like a system message. */
export function RecalledNote(props: {
  readonly message: ChatMessage;
  readonly selfId: string | null;
}) {
  const m = useMessages();
  if (props.message.recalled === undefined) return null;
  return (
    <p
      className="mt-2 self-center py-1 text-center text-xs text-muted-foreground"
      data-chat-recalled={props.message.seq}
    >
      {chatRecallText(props.message.recalled, props.message.authorId, props.selfId, m)}
    </p>
  );
}

/**
 * The "…" in a message's hover toolbar: edit or recall one's own, delete as a group's owner or
 * admin. Shown while an action could ever apply; what the time still allows is read on opening.
 */
export function MessageActionsMenu(props: {
  readonly summary: ChatConversationSummary;
  readonly message: ChatMessage;
  readonly selfId: string | null;
  readonly onEdit: (message: ChatMessage) => void;
  /** fwai: after Reply set the composer to answer it, as a dialog showing the message closes. */
  readonly onReply?: () => void;
}) {
  const m = useMessages();
  const remove = useAtomCommand(chat.deleteMessage, { reportFailure: false });
  const [openedAt, setOpenedAt] = useState<number | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  // Set by Reply: the closing menu hands focus to the composer instead of its button.
  const replied = useRef(false);
  const { summary, message, selfId } = props;
  // Removed AIs are listed too, so an owner still deletes what one wrote.
  const groupBots = useChatGroupBots(summary).bots;
  const botOwnerId =
    message.authorKind === "bot"
      ? (groupBots.find((bot) => bot.id === message.authorId)?.ownerUserId ?? null)
      : null;
  const ever = chatMessageActions({
    message,
    summary,
    selfUserId: selfId,
    nowMs: Date.parse(message.createdAt),
    botOwnerId,
  });
  const canReply = chatCanReply({ summary, message, selfUserId: selfId });
  if (!canReply && !ever.edit && !ever.recall && !ever.delete) return null;
  const now =
    openedAt === null
      ? ever
      : chatMessageActions({ message, summary, selfUserId: selfId, nowMs: openedAt, botOwnerId });
  const input = { conversationId: summary.id, seq: message.seq };
  const none = !canReply && !now.edit && !now.recall && !now.delete;
  const reply = () => {
    if (selfId === null) return;
    setChatDraftReply(selfId, summary.id, chatDraftReplyOf(message, groupBots, m));
    replied.current = true;
    props.onReply?.();
  };
  return (
    <>
      <Menu onOpenChange={(open) => setOpenedAt(open ? Date.now() : null)}>
        <MenuTrigger
          aria-label={m(CHAT_MESSAGE_ACTION_COPY.messageActions)}
          render={<Button size="icon-xs" variant="ghost" />}
        >
          <EllipsisIcon />
        </MenuTrigger>
        <MenuPopup
          side="bottom"
          align="end"
          finalFocus={() => {
            // Nothing returned: the menu's own choice (its button, or where an action moved it).
            if (!replied.current) return;
            replied.current = false;
            // As choosing a passage to quote in a thread: typing goes on in the composer.
            return document.querySelector<HTMLTextAreaElement>(
              "[data-chat-composer-body] textarea",
            );
          }}
        >
          {canReply ? (
            <MenuItem onClick={reply}>
              <ReplyIcon />
              {m(CHAT_COPY.reply)}
            </MenuItem>
          ) : null}
          {now.edit ? (
            <MenuItem onClick={() => props.onEdit(message)}>
              <PencilIcon />
              {m(CHAT_MESSAGE_ACTION_COPY.edit)}
            </MenuItem>
          ) : null}
          {now.recall ? (
            <MenuItem onClick={() => void remove(input).then(reportChatResult)}>
              <Undo2Icon />
              {m(CHAT_MESSAGE_ACTION_COPY.recall)}
            </MenuItem>
          ) : null}
          {now.delete ? (
            <MenuItem variant="destructive" onClick={() => setConfirmDelete(true)}>
              <Trash2Icon />
              {m(CHAT_MESSAGE_ACTION_COPY.delete)}
            </MenuItem>
          ) : null}
          {none ? <MenuItem disabled>{chatFailureText("too_late", m)}</MenuItem> : null}
        </MenuPopup>
      </Menu>
      {confirmDelete ? (
        <ChatConfirmDialog
          title={m(CHAT_MESSAGE_ACTION_COPY.deleteConfirmTitle)}
          detail={m(CHAT_MESSAGE_ACTION_COPY.deleteConfirmDetail)}
          confirmLabel={m(CHAT_MESSAGE_ACTION_COPY.delete)}
          onConfirm={() => remove(input).then(reportChatResult)}
          onClose={() => setConfirmDelete(false)}
        />
      ) : null}
    </>
  );
}

/**
 * The composer while a message is edited: its text, Enter saves, Escape cancels. The draft of a
 * new message waits in the normal composer underneath.
 */
export function EditComposer(props: {
  readonly summary: ChatConversationSummary;
  readonly message: ChatMessage;
  readonly candidates: ReadonlyArray<ChatMentionCandidate>;
  readonly onDone: () => void;
}) {
  const m = useMessages();
  const edit = useAtomCommand(chat.editMessage, { reportFailure: false });
  const [draft, setDraft] = useState(props.message.body);
  const [busy, setBusy] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const body = draft.trim();
  const save = () => {
    if (body.length === 0 || busy) return;
    if (body === props.message.body) {
      props.onDone();
      return;
    }
    const mentions = chatMentionsIn(body, props.candidates);
    setBusy(true);
    void edit({
      conversationId: props.summary.id,
      seq: props.message.seq,
      body,
      ...(mentions.length > 0 ? { mentions } : {}),
    }).then((result) => {
      setBusy(false);
      reportChatResult(result);
      if (result._tag === "Success") props.onDone();
    });
  };
  return (
    <ComposerSurface.Shell className="pointer-events-auto">
      <ComposerSurface.Host>
        <form
          className="relative z-10 flex flex-col"
          data-chat-editing={props.message.seq}
          onSubmit={(event) => {
            event.preventDefault();
            save();
          }}
        >
          <ComposerBanner.Dock>
            <ComposerBanner.Column>
              <ComposerBanner.Attachment>
                <ComposerBanner.Root variant="info">
                  <ComposerBanner.Row>
                    <ComposerBanner.Icon>
                      <PencilIcon />
                    </ComposerBanner.Icon>
                    <ComposerBanner.Content>
                      {m(CHAT_MESSAGE_ACTION_COPY.editingMessage)}
                    </ComposerBanner.Content>
                  </ComposerBanner.Row>
                </ComposerBanner.Root>
              </ComposerBanner.Attachment>
            </ComposerBanner.Column>
          </ComposerBanner.Dock>
          <ChatComposerMain
            editor={
              <ChatComposerDraft
                textareaRef={textareaRef}
                candidates={props.candidates}
                rows={1}
                autoFocus
                aria-label={m(CHAT_MESSAGE_ACTION_COPY.editingMessage)}
                placeholder={m(CHAT_COPY.composerPlaceholder)}
                value={draft}
                onFocus={(event) => {
                  const end = event.target.value.length;
                  event.target.setSelectionRange(end, end);
                }}
                onChange={(event) => setDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                  if (event.key === "Escape") {
                    event.preventDefault();
                    props.onDone();
                    return;
                  }
                  if (event.key === "Enter" && !event.shiftKey) {
                    event.preventDefault();
                    save();
                  }
                }}
              />
            }
            controls={
              <Button type="button" size="sm" variant="ghost" onClick={props.onDone}>
                {m(CHAT_COPY.cancel)}
              </Button>
            }
            send={
              <ChatSendButton
                label={m(CHAT_MESSAGE_ACTION_COPY.saveEdit)}
                disabled={body.length === 0 || busy}
              >
                <CheckIcon className="size-4" />
              </ChatSendButton>
            }
          />
        </form>
      </ComposerSurface.Host>
    </ComposerSurface.Shell>
  );
}
