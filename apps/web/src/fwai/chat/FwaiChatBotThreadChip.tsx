// fwai: a thread bound to a group as its AI says so where its owner sees it: a chip in the
// thread header (pause, resume, unbind, open the group) and a badge on its sidebar row.
import { useAtomSet, useAtomValue } from "@effect/atom-react";
import {
  CHAT_BOT_COPY,
  chatBotCopy,
  chatBotPausable,
  chatBotStatusText,
} from "@t3tools/client-runtime/state/chat";
import {
  AuthOrchestrationOperateScope,
  type ChatBot,
  isFwaiChatBotDeliveryThreadId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useMessages } from "gt-react";
import { BotIcon } from "lucide-react";
import { type ReactNode, useState } from "react";

import { chat, chatBotsState } from "~/state/chat";
import { serverEnvironment } from "~/state/server";
import { useEnvironmentScope } from "~/state/session";
import { isSharedEnvironmentAtom } from "~/state/sharing";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../../components/ui/button";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../../components/ui/menu";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { reportChatResult } from "./chatPeople";
import { ChatConfirmDialog } from "./FwaiChatDialogs";
import { DialogShell } from "./FwaiChatGroupDialogs";

/** The live group AI bound to this thread, on the owner's own environment only. */
function useBoundBot(threadRef: ScopedThreadRef): ChatBot | null {
  const state = useAtomValue(chatBotsState.stateAtom(threadRef.environmentId));
  return (
    state?.bots.find((bot) => bot.threadId === threadRef.threadId && bot.status !== "removed") ??
    null
  );
}

function useGroupTitle(bot: ChatBot): string {
  const m = useMessages();
  const summary = useAtomValue(chat.conversationAtom(bot.conversationId));
  return summary?.title ?? m(CHAT_BOT_COPY.groupAi);
}

/** Mounted only while messages are on and the environment is the viewer's own. */
function useShowsBots(threadRef: ScopedThreadRef) {
  const enabled = useAtomValue(chat.enabledAtom);
  const shared = useAtomValue(isSharedEnvironmentAtom(threadRef.environmentId));
  return enabled && !shared;
}

function HeaderChip(props: { readonly threadRef: ScopedThreadRef; readonly bot: ChatBot }) {
  const m = useMessages();
  const navigate = useNavigate();
  const { bot } = props;
  const title = useGroupTitle(bot);
  const update = useAtomCommand(chat.updateBot, { reportFailure: false });
  const unbind = useAtomCommand(serverEnvironment.unbindChatBot, { reportFailure: false });
  const bump = useAtomSet(chatBotsState.versionAtom(props.threadRef.environmentId));
  const [confirm, setConfirm] = useState(false);
  // Unbinding goes through the environment, which needs a session that may operate it.
  const canOperate = useEnvironmentScope(
    props.threadRef.environmentId,
    AuthOrchestrationOperateScope,
  );
  const label = chatBotCopy.groupAiOf(title, m);
  const pausable = chatBotPausable(bot.status);
  return (
    <>
      <Menu>
        <MenuTrigger
          render={
            <Button
              size="xs"
              variant="outline"
              className="max-w-48"
              aria-label={label}
              data-chat-bot-thread-chip={bot.id}
            />
          }
        >
          <BotIcon aria-hidden className="size-3" />
          <span className="truncate">{label}</span>
          {bot.status === "active" ? null : (
            <span className="text-muted-foreground">· {chatBotStatusText(bot.status, m)}</span>
          )}
        </MenuTrigger>
        <MenuPopup side="bottom" align="end">
          <MenuItem
            onClick={() =>
              void navigate({
                to: "/chat/$conversationId",
                params: { conversationId: bot.conversationId },
              })
            }
          >
            {title}
          </MenuItem>
          {pausable ? (
            <MenuItem
              onClick={() =>
                void update({
                  conversationId: bot.conversationId,
                  botId: bot.id,
                  paused: bot.status !== "paused",
                }).then((result) => {
                  reportChatResult(result);
                  bump((version) => version + 1);
                })
              }
            >
              {m(bot.status === "paused" ? CHAT_BOT_COPY.resume : CHAT_BOT_COPY.pause)}
            </MenuItem>
          ) : null}
          {canOperate ? (
            <>
              <MenuSeparator />
              <MenuItem variant="destructive" onClick={() => setConfirm(true)}>
                {m(CHAT_BOT_COPY.unbind)}
              </MenuItem>
            </>
          ) : null}
        </MenuPopup>
      </Menu>
      {confirm ? (
        <ChatConfirmDialog
          title={chatBotCopy.removeTitle(bot.name, m)}
          detail={m(CHAT_BOT_COPY.unbindDetail)}
          confirmLabel={m(CHAT_BOT_COPY.unbind)}
          onConfirm={() =>
            unbind({
              environmentId: props.threadRef.environmentId,
              input: { botId: bot.id },
            }).then((result) => {
              reportChatResult(result);
              bump((version) => version + 1);
            })
          }
          onClose={() => setConfirm(false)}
        />
      ) : null}
    </>
  );
}

function BoundHeaderChip(props: { readonly threadRef: ScopedThreadRef }) {
  const bot = useBoundBot(props.threadRef);
  return bot === null ? null : <HeaderChip threadRef={props.threadRef} bot={bot} />;
}

/** In the thread header: "AI in <group>", with pause or resume, unbind and the group. */
export function FwaiChatBotThreadChip(props: { readonly threadRef: ScopedThreadRef }) {
  return useShowsBots(props.threadRef) ? <BoundHeaderChip threadRef={props.threadRef} /> : null;
}

function RowBadge(props: { readonly bot: ChatBot }) {
  const m = useMessages();
  const title = useGroupTitle(props.bot);
  const label = chatBotCopy.groupAiOf(title, m);
  return (
    <SharedTooltipTrigger
      label={label}
      render={
        <span
          role="img"
          aria-label={label}
          className="inline-flex shrink-0 items-center text-muted-foreground"
          data-chat-bot-row-badge={props.bot.id}
        />
      }
    >
      <BotIcon className="size-3" />
    </SharedTooltipTrigger>
  );
}

function BoundRowBadge(props: { readonly threadRef: ScopedThreadRef }) {
  const bot = useBoundBot(props.threadRef);
  return bot === null ? null : <RowBadge bot={bot} />;
}

/** On a sidebar thread row: a small AI mark naming the group it works for. */
export function FwaiChatBotRowBadge(props: { readonly threadRef: ScopedThreadRef }) {
  return useShowsBots(props.threadRef) ? <BoundRowBadge threadRef={props.threadRef} /> : null;
}

/**
 * Before the share dialog: a thread a group chat's AI runs in is never shared (the environment
 * refuses too), so this says to unbind it first instead of offering shares that would fail.
 */
export function FwaiChatBotShareGate(props: {
  readonly threadRef: ScopedThreadRef;
  readonly onClose: () => void;
  readonly children: ReactNode;
}) {
  const m = useMessages();
  const shared = useAtomValue(isSharedEnvironmentAtom(props.threadRef.environmentId));
  const state = useAtomValue(chatBotsState.stateAtom(props.threadRef.environmentId));
  // A group request's side chat is known by its id, whatever the bots' state.
  const request = !shared && isFwaiChatBotDeliveryThreadId(props.threadRef.threadId);
  const bound =
    request ||
    (!shared &&
      state?.bots.some(
        (bot) => bot.threadId === props.threadRef.threadId && bot.status !== "removed",
      ) === true);
  if (!bound) return props.children;
  return (
    <DialogShell
      title={m(CHAT_BOT_COPY.shareBlockedTitle)}
      description={m(
        request ? CHAT_BOT_COPY.requestShareBlockedDetail : CHAT_BOT_COPY.shareBlockedDetail,
      )}
      onClose={props.onClose}
      footer={
        <Button size="sm" onClick={props.onClose}>
          {m(CHAT_BOT_COPY.done)}
        </Button>
      }
    />
  );
}
