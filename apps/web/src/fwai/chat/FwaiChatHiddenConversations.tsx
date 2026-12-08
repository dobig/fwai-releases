import { useAtomValue } from "@effect/atom-react";
import {
  CHAT_COPY,
  chatConversationTitle,
  chatPeer,
  chatPreviewText,
} from "@t3tools/client-runtime/state/chat";
import type { ChatConversationSummary } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { useMessages } from "gt-react";
import { ChevronRightIcon, EyeIcon, EyeOffIcon } from "lucide-react";
import { useState } from "react";

import { cn } from "~/lib/utils";
import { chat } from "~/state/chat";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../../components/ui/button";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import {
  ChatAvatar,
  ChatListPlaceholder,
  GroupAvatar,
  reportChatResult,
  useChatSelfId,
  useCloseMobileSidebar,
} from "./chatPeople";
import { ChatSidebarRowBody, ROW_ACTION_CLASS, ROW_LINK_CLASS } from "./FwaiChatSidebarRow";

/** A hidden conversation, dimmed, with "Show in list" where a row's menu is. */
function HiddenConversationRow(props: {
  readonly summary: ChatConversationSummary;
  readonly active: boolean;
}) {
  const m = useMessages();
  const selfId = useChatSelfId();
  const closeMobileSidebar = useCloseMobileSidebar();
  const setHidden = useAtomCommand(chat.setHidden, { reportFailure: false });
  const [busy, setBusy] = useState(false);
  const { summary } = props;
  const peer = chatPeer(summary, selfId);
  const title = chatConversationTitle(summary, selfId, m);
  return (
    <li className="group/chat-row relative list-none py-0.5" data-chat-hidden-row={summary.id}>
      <Link
        to="/chat/$conversationId"
        params={{ conversationId: summary.id }}
        onClick={closeMobileSidebar}
        aria-current={props.active ? "page" : undefined}
        className={cn(
          ROW_LINK_CLASS,
          "opacity-70",
          props.active ? "bg-sidebar-row-active" : "hover:bg-sidebar-row-hover",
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
          line={chatPreviewText(summary, selfId, m) || null}
        />
      </Link>
      <span className={ROW_ACTION_CLASS}>
        <SharedTooltipTrigger
          label={m(CHAT_COPY.unhideConversation)}
          render={
            <Button
              size="icon-xs-pill"
              variant="ghost-muted"
              aria-label={m(CHAT_COPY.unhideConversation)}
              disabled={busy}
              onClick={() => {
                setBusy(true);
                void setHidden({ conversationId: summary.id, hidden: false })
                  .then(reportChatResult)
                  .finally(() => setBusy(false));
              }}
            />
          }
        >
          <EyeIcon />
        </SharedTooltipTrigger>
      </span>
    </li>
  );
}

/** The foot of the Messages list: conversations the person hid, read when opened. */
export function FwaiChatHiddenConversations(props: { readonly activeId: string | null }) {
  const m = useMessages();
  const state = useAtomValue(chat.hiddenConversationsValueAtom);
  const loadHidden = useAtomCommand(chat.loadHidden, { reportFailure: false });
  const [open, setOpen] = useState(false);
  return (
    <div className="mt-2 px-(--sidebar-row-content-inset)" data-fwai-chat-hidden="">
      <button
        type="button"
        aria-expanded={open}
        className="flex w-full items-center gap-1.5 rounded-md py-1 text-xs text-sidebar-muted-foreground outline-none hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        onClick={() => {
          if (!open) void loadHidden();
          setOpen(!open);
        }}
      >
        <EyeOffIcon className="size-3.5" />
        <span className="flex-1 text-left">{m(CHAT_COPY.hiddenConversations)}</span>
        <ChevronRightIcon className={cn("size-3.5 transition-transform", open && "rotate-90")} />
      </button>
      {open ? (
        state.conversations.length === 0 ? (
          <ChatListPlaceholder
            loaded={state.loaded && !state.loading}
            failed={state.error._tag === "Some"}
            failedText={m(CHAT_COPY.hiddenConversationsFailed)}
            emptyText={m(CHAT_COPY.noHiddenConversations)}
            className="py-2 text-xs text-sidebar-muted-foreground"
          />
        ) : (
          <ul aria-label={m(CHAT_COPY.hiddenConversations)} className="flex flex-col">
            {state.conversations.map((summary) => (
              <HiddenConversationRow
                key={summary.id}
                summary={summary}
                active={summary.id === props.activeId}
              />
            ))}
          </ul>
        )
      ) : null}
    </div>
  );
}
