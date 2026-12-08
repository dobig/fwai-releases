import { ArchiveIcon, BellOffIcon, EllipsisIcon, SquarePenIcon, Trash2Icon } from "lucide-react";
import { useAtomValue } from "@effect/atom-react";
import {
  CHAT_COPY,
  chatConversationTitle,
  chatCopy,
  chatPeer,
  chatPreviewText,
} from "@t3tools/client-runtime/state/chat";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import type { ChatConversationSummary } from "@t3tools/contracts";
import { Link, useLocation, useNavigate } from "@tanstack/react-router";
import { useMessages } from "gt-react";
import { type MouseEvent as ReactMouseEvent, useState } from "react";

import { cn } from "~/lib/utils";
import { chat } from "~/state/chat";
import { useAtomCommand } from "~/state/use-atom-command";
import { contextMenuSourceOf } from "../../contextMenuSource";
import { readLocalApi } from "../../localApi";
import { Button } from "../../components/ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../../components/ui/menu";
import { SidebarGroup } from "../../components/ui/sidebar";
import {
  ChatAvatar,
  ChatListPlaceholder,
  ExternalBadge,
  GroupAvatar,
  reportChatResult,
  useChatSelfId,
  useCloseMobileSidebar,
  useIsExternal,
} from "./chatPeople";
import { ChatConfirmDialog, NewMessageDialog } from "./FwaiChatDialogs";
import {
  ChatSidebarRowBody,
  ROW_ACTION_CLASS,
  ROW_LINK_CLASS,
  ROW_TIME_CLASS,
  TimeLabel,
} from "./FwaiChatSidebarRow";
import { FwaiChatHiddenConversations } from "./FwaiChatHiddenConversations";
import { FwaiChatPendingCards } from "./FwaiChatInvitationCards";

export function UnreadBadge(props: { readonly count: number; readonly className?: string }) {
  if (props.count <= 0) return null;
  return (
    <span
      className={cn(
        "inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-primary px-1 text-2xs font-semibold text-primary-foreground tabular-nums",
        props.className,
      )}
    >
      {props.count > 99 ? "99+" : props.count}
    </span>
  );
}

/**
 * A conversation's menu, from right-click or its "…": hide it until the next message, or delete
 * it on this side (asked first). Leaving the open conversation goes back to the list.
 */
function useConversationMenu(summary: ChatConversationSummary, active: boolean) {
  const m = useMessages();
  const navigate = useNavigate();
  const setHidden = useAtomCommand(chat.setHidden, { reportFailure: false });
  const clear = useAtomCommand(chat.clearConversation, { reportFailure: false });
  const [confirmDelete, setConfirmDelete] = useState(false);
  /** Leaves the open conversation only once the relay did it; a failure stays and says so. */
  const thenLeave = (result: AtomCommandResult<unknown, unknown>) => {
    reportChatResult(result);
    if (result._tag === "Success" && active) void navigate({ to: "/chat" });
  };
  const hide = () => void setHidden({ conversationId: summary.id, hidden: true }).then(thenLeave);
  const askDelete = () => setConfirmDelete(true);
  const open = (event: ReactMouseEvent) => {
    const api = readLocalApi();
    if (!api) return;
    event.preventDefault();
    event.stopPropagation();
    void api.contextMenu
      .show(
        [
          { id: "hide", label: m(CHAT_COPY.hideConversation), icon: "archive" },
          {
            id: "delete",
            label: m(CHAT_COPY.deleteConversation),
            icon: "trash",
            destructive: true,
          },
        ],
        { x: event.clientX, y: event.clientY },
        contextMenuSourceOf(event),
      )
      .then((action) => {
        if (action === "hide") hide();
        if (action === "delete") askDelete();
      });
  };
  const dialog = confirmDelete ? (
    <ChatConfirmDialog
      title={m(CHAT_COPY.deleteConversationConfirmTitle)}
      detail={m(CHAT_COPY.deleteConversationConfirmDetail)}
      confirmLabel={m(CHAT_COPY.deleteConversation)}
      onConfirm={() => clear(summary.id).then(thenLeave)}
      onClose={() => setConfirmDelete(false)}
    />
  ) : null;
  return { open, hide, askDelete, dialog };
}

/** A conversation in the list: avatar, title and time, then its latest message. */
function ConversationRow(props: {
  readonly summary: ChatConversationSummary;
  readonly active: boolean;
  readonly unsent: boolean;
}) {
  const m = useMessages();
  const menu = useConversationMenu(props.summary, props.active);
  const selfId = useChatSelfId();
  const closeMobileSidebar = useCloseMobileSidebar();
  const { summary } = props;
  const peer = chatPeer(summary, selfId);
  const external = useIsExternal(peer?.userId ?? null);
  const title = chatConversationTitle(summary, selfId, m);
  const preview = chatPreviewText(summary, selfId, m);
  const unread = summary.muted ? 0 : summary.unreadCount;
  const line =
    preview !== "" || props.unsent ? (
      <span className={cn(unread > 0 && "text-sidebar-foreground")}>
        {props.unsent ? <span className="text-destructive">{m(CHAT_COPY.notSent)} · </span> : null}
        {preview}
      </span>
    ) : summary.kind === "group" ? (
      chatCopy.memberCount(summary.members.filter((it) => it.state === "active").length, m)
    ) : null;
  return (
    <li className="group/chat-row relative list-none py-0.5">
      <Link
        to="/chat/$conversationId"
        params={{ conversationId: summary.id }}
        onClick={closeMobileSidebar}
        onContextMenu={menu.open}
        aria-current={props.active ? "page" : undefined}
        data-chat-conversation={summary.id}
        className={cn(
          ROW_LINK_CLASS,
          props.active
            ? "bg-sidebar-row-active light:ring-1 light:ring-inset light:ring-sidebar-border/70"
            : "hover:bg-sidebar-row-hover",
        )}
      >
        <ChatSidebarRowBody
          avatar={
            peer !== undefined ? (
              <ChatAvatar userId={peer.userId} name={title} size="row" />
            ) : (
              <GroupAvatar conversationId={summary.id} title={title} />
            )
          }
          title={title}
          strong={unread > 0}
          titleExtra={external === true ? <ExternalBadge /> : null}
          trailing={
            <>
              {summary.muted ? (
                <BellOffIcon
                  aria-label={m(CHAT_COPY.muted)}
                  role="img"
                  className="size-3 shrink-0 text-secondary-label"
                />
              ) : null}
              <span className={ROW_TIME_CLASS}>
                <TimeLabel timestamp={summary.updatedAt} />
              </span>
            </>
          }
          line={line}
          lineTrailing={<UnreadBadge count={unread} />}
        />
      </Link>
      <Menu>
        <span className={ROW_ACTION_CLASS}>
          <MenuTrigger
            aria-label={`${m(CHAT_COPY.conversationActions)}: ${title}`}
            render={<Button size="icon-xs-pill" variant="ghost-muted" />}
          >
            <EllipsisIcon />
          </MenuTrigger>
        </span>
        <MenuPopup side="bottom" align="end">
          <MenuItem onClick={menu.hide}>
            <ArchiveIcon />
            {m(CHAT_COPY.hideConversation)}
          </MenuItem>
          <MenuItem variant="destructive" onClick={menu.askDelete}>
            <Trash2Icon />
            {m(CHAT_COPY.deleteConversation)}
          </MenuItem>
        </MenuPopup>
      </Menu>
      {menu.dialog}
    </li>
  );
}

/** The conversation rows on the Messages side of the sidebar. */
export function FwaiChatSidebarList() {
  const m = useMessages();
  const enabled = useAtomValue(chat.enabledAtom);
  const pathname = useLocation({ select: (location) => location.pathname });
  const state = useAtomValue(chat.conversationsValueAtom);
  const [newOpen, setNewOpen] = useState(false);
  if (!enabled) return null;
  const activeId = pathname.startsWith("/chat/") ? decodeURIComponent(pathname.slice(6)) : null;
  return (
    <SidebarGroup className="flex-1" data-fwai-chat-list="">
      <FwaiChatPendingCards />
      {state.conversations.length === 0 ? (
        state.loaded ? (
          <div className="flex flex-col items-center gap-2 px-(--sidebar-row-content-inset) py-6 text-center text-xs text-sidebar-muted-foreground">
            <span>{m(CHAT_COPY.emptyTitle)}</span>
            <Button size="xs" variant="outline" onClick={() => setNewOpen(true)}>
              <SquarePenIcon />
              {m(CHAT_COPY.newMessage)}
            </Button>
          </div>
        ) : (
          <ChatListPlaceholder
            loaded={state.loaded}
            failed={state.error._tag === "Some"}
            failedText={m(CHAT_COPY.conversationsFailed)}
            emptyText=""
            className="px-(--sidebar-row-content-inset) py-6 text-xs text-sidebar-muted-foreground"
          />
        )
      ) : (
        <ul aria-label={m(CHAT_COPY.messagesTab)} className="flex flex-col">
          {state.conversations.map((summary) => (
            <ConversationRow
              key={summary.id}
              summary={summary}
              active={summary.id === activeId}
              unsent={state.unsent.has(summary.id)}
            />
          ))}
        </ul>
      )}
      {state.loaded ? <FwaiChatHiddenConversations activeId={activeId} /> : null}
      {newOpen ? <NewMessageDialog onClose={() => setNewOpen(false)} /> : null}
    </SidebarGroup>
  );
}
