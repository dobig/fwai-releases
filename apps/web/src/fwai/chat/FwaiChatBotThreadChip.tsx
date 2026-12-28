// fwai: a thread bound to a group as its AI says so where its owner sees it: a chip in the
// thread header (pause, resume, unbind, open the group) and a badge on its sidebar row; a thread
// in several groups has one chip listing each group's actions (dobig/fwai_code#723).
import { useAtomSet, useAtomValue } from "@effect/atom-react";
import { isPersonalAgentOwnThreadId } from "@t3tools/client-runtime/fwai/personal-agent-threads";
import {
  CHAT_BOT_COPY,
  chatBotCopy,
  chatBotPausable,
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
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useMessages } from "gt-react";
import { BotIcon } from "lucide-react";
import { Fragment, type ReactNode, useState } from "react";

import { chat, chatBotsState } from "~/state/chat";
import { serverEnvironment } from "~/state/server";
import { useEnvironmentScope } from "~/state/session";
import { isSharedEnvironmentAtom } from "~/state/sharing";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../../components/ui/button";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "../../components/ui/menu";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { reportChatResult } from "./chatPeople";
import { ChatConfirmDialog } from "./FwaiChatDialogs";
import { DialogShell } from "./FwaiChatGroupDialogs";

/** The live group AIs bound to this thread, one per group (dobig/fwai_code#723). */
function useBoundBots(threadRef: ScopedThreadRef): ReadonlyArray<ChatBot> {
  const state = useAtomValue(chatBotsState.stateAtom(threadRef.environmentId));
  return chatBotThreadBindings(state?.bots ?? [], threadRef.threadId);
}

/** Every bound group's name, in binding order. */
function useGroupTitles(bots: ReadonlyArray<ChatBot>): ReadonlyArray<string> {
  const m = useMessages();
  const titles = useAtomValue(
    chat.groupTitlesAtom(bots.map((bot) => bot.conversationId).join("\n")),
  );
  return titles.map((title) => title ?? m(CHAT_BOT_COPY.groupAi));
}

/** Mounted only while messages are on and the environment is the viewer's own. */
function useShowsBots(threadRef: ScopedThreadRef) {
  const enabled = useAtomValue(chat.enabledAtom);
  const shared = useAtomValue(isSharedEnvironmentAtom(threadRef.environmentId));
  return enabled && !shared;
}

/** One binding's actions: open its group, pause or resume, unbind. */
function BindingItems(props: {
  readonly threadRef: ScopedThreadRef;
  readonly bot: ChatBot;
  readonly openLabel: string;
  /** Alone in the menu, unbind sits apart; in a group's section it is one more action. */
  readonly separateUnbind: boolean;
  readonly onUnbind: (bot: ChatBot) => void;
}) {
  const m = useMessages();
  const navigate = useNavigate();
  const { bot } = props;
  const update = useAtomCommand(chat.updateBot, { reportFailure: false });
  const bump = useAtomSet(chatBotsState.versionAtom(props.threadRef.environmentId));
  // Unbinding goes through the environment, which needs a session that may operate it.
  const canOperate = useEnvironmentScope(
    props.threadRef.environmentId,
    AuthOrchestrationOperateScope,
  );
  return (
    <>
      <MenuItem
        onClick={() =>
          void navigate({
            to: "/chat/$conversationId",
            params: { conversationId: bot.conversationId },
          })
        }
      >
        {props.openLabel}
      </MenuItem>
      {chatBotPausable(bot.status) ? (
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
          {props.separateUnbind ? <MenuSeparator /> : null}
          <MenuItem variant="destructive" onClick={() => props.onUnbind(bot)}>
            {m(CHAT_BOT_COPY.unbind)}
          </MenuItem>
        </>
      ) : null}
    </>
  );
}

function BindingGroup(props: {
  readonly threadRef: ScopedThreadRef;
  readonly bot: ChatBot;
  readonly title: string;
  readonly onUnbind: (bot: ChatBot) => void;
}) {
  const m = useMessages();
  const { title } = props;
  const status = props.bot.status === "active" ? null : chatBotStatusText(props.bot.status, m);
  return (
    <MenuGroup data-chat-bot-binding={props.bot.id}>
      <MenuGroupLabel>{status === null ? title : `${title} · ${status}`}</MenuGroupLabel>
      <BindingItems
        threadRef={props.threadRef}
        bot={props.bot}
        openLabel={m(CHAT_BOT_COPY.openGroup)}
        separateUnbind={false}
        onUnbind={props.onUnbind}
      />
    </MenuGroup>
  );
}

function HeaderChip(props: {
  readonly threadRef: ScopedThreadRef;
  readonly bots: ReadonlyArray<ChatBot>;
}) {
  const m = useMessages();
  const { bots } = props;
  const titles = useGroupTitles(bots);
  const unbind = useAtomCommand(serverEnvironment.unbindChatBot, { reportFailure: false });
  const bump = useAtomSet(chatBotsState.versionAtom(props.threadRef.environmentId));
  const [confirm, setConfirm] = useState<ChatBot | null>(null);
  const label = chatBotThreadLabel(titles, m);
  const status = chatBotThreadStatus(bots);
  const statusText = status === null ? null : chatBotStatusText(status, m);
  const single = bots.length === 1 ? bots[0]! : null;
  const confirmIndex = confirm === null ? -1 : bots.findIndex((bot) => bot.id === confirm.id);
  return (
    <>
      <Menu>
        <MenuTrigger
          render={
            <Button
              size="xs"
              variant="outline"
              className="max-w-48"
              aria-label={statusText === null ? label : `${label} · ${statusText}`}
              data-chat-bot-thread-chip={single?.id ?? bots.length}
            />
          }
        >
          <BotIcon aria-hidden className="size-3" />
          <span className="truncate">{label}</span>
          {statusText === null ? null : (
            <span className="text-muted-foreground">· {statusText}</span>
          )}
        </MenuTrigger>
        <MenuPopup side="bottom" align="end">
          {single !== null ? (
            <BindingItems
              threadRef={props.threadRef}
              bot={single}
              openLabel={titles[0]!}
              separateUnbind
              onUnbind={setConfirm}
            />
          ) : (
            bots.map((bot, index) => (
              <Fragment key={bot.id}>
                {index === 0 ? null : <MenuSeparator />}
                <BindingGroup
                  threadRef={props.threadRef}
                  bot={bot}
                  title={titles[index]!}
                  onUnbind={setConfirm}
                />
              </Fragment>
            ))
          )}
        </MenuPopup>
      </Menu>
      {confirm !== null ? (
        <ChatConfirmDialog
          title={
            single === null && confirmIndex >= 0
              ? chatBotCopy.removeFromGroupTitle(confirm.name, titles[confirmIndex]!, m)
              : chatBotCopy.removeTitle(confirm.name, m)
          }
          detail={m(CHAT_BOT_COPY.unbindDetail)}
          confirmLabel={m(CHAT_BOT_COPY.unbind)}
          onConfirm={() =>
            unbind({
              environmentId: confirm.environmentId,
              input: { botId: confirm.id },
            }).then((result) => {
              reportChatResult(result);
              bump((version) => version + 1);
            })
          }
          onClose={() => setConfirm(null)}
        />
      ) : null}
    </>
  );
}

function BoundHeaderChip(props: { readonly threadRef: ScopedThreadRef }) {
  const bots = useBoundBots(props.threadRef);
  return bots.length === 0 ? null : <HeaderChip threadRef={props.threadRef} bots={bots} />;
}

/**
 * In the thread header: "AI in <group>", with pause or resume, unbind and the group; a thread in
 * several groups says how many and lists those actions per group.
 */
export function FwaiChatBotThreadChip(props: { readonly threadRef: ScopedThreadRef }) {
  return useShowsBots(props.threadRef) ? <BoundHeaderChip threadRef={props.threadRef} /> : null;
}

function RowBadge(props: { readonly bots: ReadonlyArray<ChatBot> }) {
  const m = useMessages();
  const titles = useGroupTitles(props.bots);
  const label = chatBotThreadDetail(titles, m);
  return (
    <SharedTooltipTrigger
      label={label}
      render={
        <span
          role="img"
          aria-label={label}
          className="inline-flex shrink-0 items-center text-muted-foreground"
          data-chat-bot-row-badge={props.bots.map((bot) => bot.id).join(" ")}
        />
      }
    >
      <BotIcon className="size-3" />
    </SharedTooltipTrigger>
  );
}

function BoundRowBadge(props: { readonly threadRef: ScopedThreadRef }) {
  const bots = useBoundBots(props.threadRef);
  return bots.length === 0 ? null : <RowBadge bots={bots} />;
}

/** On a sidebar thread row: a small AI mark naming the groups it works for. */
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
    <DialogShell
      title={m(agents ? CHAT_BOT_COPY.agentShareBlockedTitle : CHAT_BOT_COPY.shareBlockedTitle)}
      description={m(
        agents
          ? CHAT_BOT_COPY.agentShareBlockedDetail
          : request
            ? CHAT_BOT_COPY.requestShareBlockedDetail
            : CHAT_BOT_COPY.shareBlockedDetail,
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
