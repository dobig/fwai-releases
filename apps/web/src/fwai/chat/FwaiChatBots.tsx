// fwai: group AIs on web and desktop: adding one, its settings, its replies and work in
// the timeline, and the AI and scheduled task lists of a group's details card.
import { useAtomValue } from "@effect/atom-react";
import { isSharedEnvironmentEntry } from "@t3tools/client-runtime/connection";
import {
  CHAT_BOT_COPY,
  CHAT_BOT_GRANT_COPY,
  CHAT_BOT_CONCURRENCY_CHOICES,
  CHAT_BOT_MENTION_POLICIES,
  CHAT_BOT_SCHEDULE_DISPLAYS,
  CHAT_COPY,
  CHAT_SCHEDULE_RUN_COPY,
  chatBindFailureText,
  chatBotBoundThreadIds,
  chatBotCeilingAddsText,
  chatBotCeilingCopy,
  chatBotGrantCeilingAdds,
  chatBotGrantDraft,
  chatBotGrantDraftWithoutUnconfirmed,
  chatBotGrantWriteOf,
  chatBotNewGrantBase,
  chatBotPolicyOfWrite,
  chatBotRiskNoteText,
  chatBotCopy,
  chatBotBackgroundText,
  chatBotDeliveryPhase,
  chatBotDeliveryThreadOf,
  chatCanOpenReplySideChat,
  type ChatBotFailureNotice,
  chatBotFailureNoteText,
  type ChatBotOfflineNotice,
  chatBotOfflineNoteText,
  chatBotWorkDeliveries,
  chatBotFailureReasonText,
  chatBotMentionNoticeText,
  chatBotMentionPolicyText,
  chatBotOpenChainOf,
  chatBotOwnerText,
  chatBotPausable,
  chatBotReplyDurationMs,
  chatBotReplyRunView,
  chatBotRunView,
  chatBotScheduleDisplayText,
  chatBotStatusText,
  chatBotTakesRequests,
  type ChatBotTriggerView,
  chatCanCancelDelivery,
  chatCanReviewApproval,
  chatCanConfirmSchedule,
  chatCanEditBot,
  chatCanManageSchedule,
  chatCanRemoveBot,
  chatCanStopChain,
  chatExternalCount,
  chatFormatDuration,
  type ChatGroupAccess,
  chatGroupAccess,
  chatGroupAllows,
  chatLiveBots,
  type ChatMentionCandidate,
  chatPersonName,
  type RelayChatConversations,
  type ChatBotProjectChoice,
  resolveChatBotProjectChoice,
} from "@t3tools/client-runtime/state/chat";
import { sideChatReplyTarget } from "@t3tools/client-runtime/fwai/side-chat-reply";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  type ChatBot,
  type ChatBotDeliverySummary,
  type ChatBotMentionPolicy,
  type ChatBotPolicy,
  type ChatBotSchedule,
  type ChatConversationSummary,
  type ChatMessage,
  CHAT_BOT_INSTRUCTIONS_MAX_LENGTH,
  chatBotConcurrentDeliveries,
  chatBotScheduleDisplay,
  chatScheduleIsPending,
  DEFAULT_CHAT_BOT_POLICY,
  type EnvironmentId,
  type ModelSelection,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useMessages } from "gt-react";
import {
  AlertCircleIcon,
  AlertTriangleIcon,
  AtSignIcon,
  BotIcon,
  CheckIcon,
  ClockIcon,
  EllipsisIcon,
  MessagesSquareIcon,
  PauseIcon,
  PlayIcon,
  RotateCwIcon,
  Trash2Icon,
  WifiOffIcon,
} from "lucide-react";
import { useEffect, useState } from "react";

import { cn } from "~/lib/utils";
import { FwaiGroupConfirmCards } from "../confirmCards/FwaiGroupConfirmCards";
import { BotPermissionCards, BotPermissionRequestsList } from "./FwaiBotPermissionCards";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { chat, chatBotsState } from "~/state/chat";
import { useConnectedEnvironmentIds, useEnvironments } from "~/state/environments";
import { serverEnvironment } from "~/state/server";
import { environmentSnapshotAtom } from "~/state/shell";
import { useCommandPaletteStore } from "~/commandPaletteStore";
import { useScratchProject } from "~/hooks/useScratchProject";
import { openAddProjectForHandBack, releaseProjectHandBack } from "../fwaiProjectHandBack";
import { useAtomCommand } from "~/state/use-atom-command";
import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../../components/ui/menu";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../../components/ui/select";
import { Switch } from "../../components/ui/switch";
import { Textarea } from "../../components/ui/textarea";
import { Toggle, ToggleGroup } from "../../components/ui/toggle-group";
import {
  AiBadge,
  BotAvatar,
  ChatAvatar,
  reportChatResult,
  useChatSelfId,
  useExternalCheck,
} from "./chatPeople";
import { useMachineCeiling, useOwnEnvironments } from "./FwaiChatBotCeiling";
import { BotGrantEditor, BotPermissionsSettings } from "./FwaiChatBotGrants";
import {
  BotModelSetting,
  ChatBotNewThreadModelField,
  useChatBotModelLabel,
  useChatBotNewThreadModel,
} from "./FwaiChatBotModel";
import { ChatConfirmDialog } from "./FwaiChatDialogs";
import { DialogShell } from "./FwaiChatGroupDialogs";
import { MessageAttachments } from "./FwaiChatAttachments";
import {
  ChatBotProjectPicker,
  ChatBotThreadPicker,
  useChatBotProjects,
  useChatBotThreads,
} from "./FwaiChatBotPickers";
import { FwaiChatMarkdown } from "./FwaiChatMarkdown";
import { openSideChatReply } from "./sideChatReply";
import { ChatAuthorName, ChatMessageLayout } from "./FwaiChatMessageRow";

export { BotAvatar };

/** The group's AIs, its unfinished deliveries and schedules, kept current while shown. */
export function useChatGroupBots(summary: ChatConversationSummary) {
  return useAtomValue(chat.groupAtom(summary.id));
}

/** AIs a message can mention, paused and broken ones greyed out; offline ones still take it. */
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

function useGroupAccess(summary: ChatConversationSummary): ChatGroupAccess {
  return chatGroupAccess(summary, useChatSelfId());
}

// The timeline.

function Chip(props: { readonly children: React.ReactNode; readonly primary?: boolean }) {
  return (
    <span
      className={cn(
        "inline-flex min-w-0 items-center gap-1 rounded-full border px-2 py-0.5 text-2xs",
        props.primary
          ? "border-primary/30 bg-primary/8 text-primary"
          : "border-border text-muted-foreground",
      )}
    >
      {props.children}
    </span>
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
  if (trigger.kind === "user") {
    const name = personName(trigger);
    return (
      <Chip>
        <ChatAvatar userId={trigger.userId} name={name} size="xs" />
        <span className="truncate">{chatBotCopy.mentionedBy(name, m)}</span>
      </Chip>
    );
  }
  if (trigger.kind === "agent") {
    return (
      <Chip>
        <BotAvatar botId={trigger.botId} name={trigger.botName} size="xs" />
        <span className="truncate">
          {trigger.root === null
            ? chatBotCopy.wokenByBot(trigger.botName, m)
            : chatBotCopy.wokenBy(trigger.botName, personName(trigger.root), m)}
        </span>
      </Chip>
    );
  }
  return (
    <Chip>
      <ClockIcon aria-hidden className="size-3" />
      <span className="truncate">{chatBotCopy.scheduledBy(trigger.scheduleName, m)}</span>
    </Chip>
  );
}

/** An AI's name, the menu of what the reader may do to it, and its badges. */
export function BotAuthor(props: {
  readonly summary: ChatConversationSummary;
  readonly bot: ChatBot | undefined;
  readonly fallbackName: string;
}) {
  const m = useMessages();
  const name = props.bot?.name ?? props.fallbackName;
  return (
    <>
      {props.bot === undefined ? (
        <ChatAuthorName>{name}</ChatAuthorName>
      ) : (
        <BotActionsMenu
          summary={props.summary}
          bot={props.bot}
          label={`${m(CHAT_BOT_COPY.settings)}: ${name}`}
          trigger={
            <button
              type="button"
              className="min-w-0 rounded-md text-start outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
            />
          }
        >
          <ChatAuthorName>{name}</ChatAuthorName>
        </BotActionsMenu>
      )}
      <AiBadge />
      {props.bot?.status === "removed" ? (
        <Badge variant="outline" size="sm" className="self-center">
          {m(CHAT_BOT_COPY.removed)}
        </Badge>
      ) : null}
      {props.bot?.status === "offline" ? (
        <Badge variant="outline" size="sm" className="self-center" data-chat-bot-offline="">
          {m(CHAT_BOT_COPY.statusOffline)}
        </Badge>
      ) : null}
    </>
  );
}

/** An AI's reply, laid out like a person's message: what woke it, its chain, whom it woke. */
export function BotReplyRow(props: {
  readonly summary: ChatConversationSummary;
  readonly message: ChatMessage;
  readonly messages: ReadonlyMap<number, ChatMessage>;
  readonly actions?: React.ReactNode;
  readonly focused?: boolean;
  readonly replying?: boolean;
  readonly onClick?: (event: React.MouseEvent<HTMLDivElement>) => void;
  /** Opened from a scheduled task's card, which already names the task: no chip says what woke it. */
  readonly hideTrigger?: boolean;
  /** Above the reply: the line a scheduled run folded in place collapses from. */
  readonly lead?: React.ReactNode;
  /** A scheduled run in place its AI marked handled. */
  readonly resolved?: boolean;
}) {
  const m = useMessages();
  const selfId = useChatSelfId();
  const access = useGroupAccess(props.summary);
  const group = useChatGroupBots(props.summary);
  const stopChain = useAtomCommand(chat.stopBotChain, { reportFailure: false });
  const { message } = props;
  const bot = group.bots.find((item) => item.id === message.authorId);
  const run = chatBotReplyRunView(message, props.messages, group.bots);
  const duration = chatBotReplyDurationMs(message, props.messages);
  const woken = message.mentions.filter((mention) => mention.kind === "bot");
  const openChain = chatBotOpenChainOf(message, group.deliveries);
  const canStop =
    openChain !== null &&
    chatCanStopChain(openChain, group.deliveries, group.bots, selfId, access, props.messages);
  const meta = [
    bot === undefined ? null : chatBotOwnerText(bot, selfId, m),
    duration === null ? null : chatBotCopy.tookFor(chatFormatDuration(duration), m),
  ].filter((part) => part !== null);
  const name = bot?.name ?? message.authorUsername ?? "AI";
  const connected = useConnectedEnvironmentIds();
  const sideChat =
    chatCanOpenReplySideChat(message, bot, selfId) &&
    bot !== undefined &&
    connected.includes(bot.environmentId);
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
    <ChatMessageLayout
      startsRun
      at={message.createdAt}
      avatar={<BotAvatar botId={message.authorId} name={name} size="row" />}
      author={<BotAuthor summary={props.summary} bot={bot} fallbackName={name} />}
      meta={meta.length > 0 ? `· ${meta.join(" · ")}` : null}
      actions={props.actions}
      focused={props.focused === true}
      replying={props.replying === true}
      onClick={props.onClick}
      data-chat-message={message.seq}
      data-chat-bot-reply={message.seq}
    >
      {props.lead === undefined ? null : <div className="mt-1 mb-1.5 max-w-xl">{props.lead}</div>}
      <div dir="auto" className="min-w-0 text-foreground">
        <FwaiChatMarkdown text={message.body} />
      </div>
      {message.attachments !== undefined && message.attachments.length > 0 ? (
        <div className="mt-1.5">
          <MessageAttachments
            conversationId={props.summary.id}
            seq={message.seq}
            attachments={message.attachments}
            mine={false}
          />
        </div>
      ) : null}
      {chips ? (
        <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
          {trigger !== null ? <TriggerChip trigger={trigger} selfId={selfId} /> : null}
          {resolved ? (
            <Badge variant="outline" size="sm" data-chat-schedule-run-resolved={message.seq}>
              {m(CHAT_SCHEDULE_RUN_COPY.resolved)}
            </Badge>
          ) : null}
          {run.hop !== null && run.hop > 1 ? <Chip>{chatBotCopy.hop(run.hop, m)}</Chip> : null}
          {woken.map((mention) => (
            <Chip key={mention.id} primary>
              <AtSignIcon aria-hidden className="size-3" />
              {chatBotCopy.woke(group.bots.find((item) => item.id === mention.id)?.name ?? "AI", m)}
            </Chip>
          ))}
          {canStop ? (
            <Button
              size="micro"
              variant="ghost-muted"
              onClick={() =>
                void stopChain({ conversationId: props.summary.id, chainId: openChain! }).then(
                  reportChatResult,
                )
              }
            >
              {m(CHAT_BOT_COPY.stopChain)}
            </Button>
          ) : null}
          {sideChat && bot !== undefined && message.botRun !== undefined ? (
            <OpenRequestButton
              bot={bot}
              deliveryId={message.botRun.deliveryId}
              kind="sideChat"
              reply={message}
            />
          ) : null}
        </div>
      ) : null}
      <BotPermissionCards summary={props.summary} seq={message.seq} />
    </ChatMessageLayout>
  );
}

/** An AI still on it: working, waiting its turn, or waiting for its owner's approval. */
function BotDeliveryRow(props: {
  readonly summary: ChatConversationSummary;
  readonly delivery: ChatBotDeliverySummary;
  readonly messages: ReadonlyMap<number, ChatMessage>;
  readonly bots: ReadonlyArray<ChatBot>;
  readonly deliveries: ReadonlyArray<ChatBotDeliverySummary>;
}) {
  const m = useMessages();
  const selfId = useChatSelfId();
  const access = useGroupAccess(props.summary);
  const cancel = useAtomCommand(chat.cancelBotDelivery, { reportFailure: false });
  const stopChain = useAtomCommand(chat.stopBotChain, { reportFailure: false });
  const { delivery } = props;
  const bot = props.bots.find((item) => item.id === delivery.botId);
  const phase = chatBotDeliveryPhase(delivery.state, delivery.background);
  const run = chatBotRunView(delivery.triggerSeq, props.messages, props.bots);
  const owner = chatPersonName(bot?.ownerUsername ?? null, m);
  const canCancel = chatCanCancelDelivery(delivery, bot, selfId, access);
  const connected = useConnectedEnvironmentIds();
  const canReview =
    chatCanReviewApproval(delivery, bot, selfId) &&
    bot !== undefined &&
    connected.includes(bot.environmentId);
  const chainLength = props.deliveries.filter((item) => item.chainId === delivery.chainId).length;
  const canStopChain =
    (delivery.hop > 1 || chainLength > 1) &&
    chatCanStopChain(
      delivery.chainId,
      props.deliveries,
      props.bots,
      selfId,
      access,
      props.messages,
    );
  const name = bot?.name ?? "AI";
  return (
    <ChatMessageLayout
      startsRun
      at={delivery.createdAt}
      avatar={<BotAvatar botId={delivery.botId} name={name} size="row" />}
      author={<BotAuthor summary={props.summary} bot={bot} fallbackName={name} />}
      meta={bot === undefined ? null : `· ${chatBotOwnerText(bot, selfId, m)}`}
      data-chat-bot-delivery={delivery.id}
      data-phase={phase}
    >
      <div
        role="status"
        className={cn(
          "mt-1 inline-flex max-w-full flex-wrap items-center gap-2 rounded-lg border px-3 py-1.5 text-xs",
          phase === "waiting"
            ? "border-warning/40 bg-warning/8 text-warning-foreground"
            : "border-border bg-card text-muted-foreground",
        )}
      >
        {phase === "waiting" ? (
          <AlertTriangleIcon aria-hidden className="size-3.5 text-warning-foreground" />
        ) : phase === "background" ? null : (
          <span
            aria-hidden
            className={cn(
              "size-3 rounded-full border-2 border-current border-t-transparent",
              phase === "working" && "animate-spin",
            )}
          />
        )}
        {phase === "background" && delivery.background !== undefined ? (
          // The note can be long: its icon stays beside it when the row wraps.
          <span className="inline-flex min-w-0 items-start gap-2 font-medium text-foreground">
            <ClockIcon aria-hidden className="mt-px size-3.5 shrink-0 text-muted-foreground" />
            <span className="min-w-0">{chatBotBackgroundText(delivery.background, m)}</span>
          </span>
        ) : (
          <span className="font-medium text-foreground">
            {phase === "waiting"
              ? bot?.ownerUserId === selfId
                ? m(CHAT_BOT_COPY.waitingForYou)
                : chatBotCopy.waitingFor(owner, m)
              : m(phase === "working" ? CHAT_BOT_COPY.working : CHAT_BOT_COPY.queued)}
          </span>
        )}
        {phase !== "waiting" && bot !== undefined ? (
          <span>
            {bot.ownerUserId === selfId
              ? m(CHAT_BOT_COPY.inYourThread)
              : chatBotCopy.workingIn(owner, m)}
          </span>
        ) : null}
        {/* The actions wrap together, never one alone under the status. */}
        <span className="inline-flex items-center gap-2 empty:hidden">
          {canReview && bot !== undefined ? (
            <OpenRequestButton bot={bot} deliveryId={delivery.id} kind="review" />
          ) : null}
          {canCancel ? (
            <Button
              size="micro"
              variant="outline"
              onClick={() =>
                void cancel({ conversationId: props.summary.id, deliveryId: delivery.id }).then(
                  reportChatResult,
                )
              }
            >
              {m(phase === "waiting" ? CHAT_BOT_COPY.cancel : CHAT_BOT_COPY.stop)}
            </Button>
          ) : null}
        </span>
      </div>
      {canReview && bot !== undefined ? (
        <FwaiGroupConfirmCards environmentId={bot.environmentId} deliveryId={delivery.id} />
      ) : null}
      <div className="mt-1.5 flex flex-wrap items-center gap-1.5 empty:hidden">
        {run.trigger !== null ? <TriggerChip trigger={run.trigger} selfId={selfId} /> : null}
        {delivery.hop > 1 ? <Chip>{chatBotCopy.hop(delivery.hop, m)}</Chip> : null}
        {canStopChain ? (
          <Button
            size="micro"
            variant="ghost-muted"
            onClick={() =>
              void stopChain({ conversationId: props.summary.id, chainId: delivery.chainId }).then(
                reportChatResult,
              )
            }
          >
            {m(CHAT_BOT_COPY.stopChain)}
          </Button>
        ) : null}
      </div>
    </ChatMessageLayout>
  );
}

/** Unfinished AI work, at the end of the timeline where new replies will land. */
export function BotDeliveries(props: {
  readonly summary: ChatConversationSummary;
  readonly messages: ReadonlyMap<number, ChatMessage>;
}) {
  const group = useChatGroupBots(props.summary);
  const work = chatBotWorkDeliveries(group.deliveries, props.messages);
  if (work.length === 0) return null;
  const ordered = [...work].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  return (
    <>
      {ordered.map((delivery) => (
        <BotDeliveryRow
          key={delivery.id}
          summary={props.summary}
          delivery={delivery}
          messages={props.messages}
          bots={group.bots}
          deliveries={group.deliveries}
        />
      ))}
    </>
  );
}

/**
 * For the AI's owner: the side chat the request ran in (its topic's), or the AI's thread when it
 * ran there. The environment knows which, and at which message: `reply`'s answer, quoted for
 * "Side chat", or the failed request; an older one is asked nothing and the id decides.
 * `review`: the request waits there for their approval.
 */
function OpenRequestButton(props: {
  readonly bot: ChatBot;
  readonly deliveryId: string;
  readonly kind?: "review" | "open" | "sideChat";
  readonly reply?: Pick<ChatMessage, "body" | "createdAt">;
}) {
  const m = useMessages();
  const navigate = useNavigate();
  const snapshot = useAtomValue(environmentSnapshotAtom(props.bot.environmentId));
  const lookup = useAtomCommand(serverEnvironment.chatBotDeliveryThread, {
    reportFailure: false,
  });
  const kind = props.kind ?? "open";
  const onOpen = () => {
    void lookup({
      environmentId: props.bot.environmentId,
      input: {
        deliveryId: props.deliveryId,
        ...(props.reply === undefined ? {} : { sentAt: props.reply.createdAt }),
      },
    }).then((result) => {
      const found = result._tag === "Success" ? result.value : null;
      const known = found?.threadId ?? null;
      const target =
        known === null || kind === "review"
          ? null
          : sideChatReplyTarget(found, kind === "sideChat" ? "sideChat" : "open");
      if (known !== null && target !== null) {
        openSideChatReply(navigate, {
          environmentId: props.bot.environmentId,
          threadId: known,
          messageId: target.messageId,
          quote: target.quote,
          hint: props.reply?.body ?? "",
        });
        return;
      }
      const threadId =
        known ??
        chatBotDeliveryThreadOf(props.bot, props.deliveryId, (id) =>
          (snapshot?.threads ?? []).some((thread) => thread.id === id),
        ).threadId;
      void navigate({
        to: "/$environmentId/$threadId",
        params: { environmentId: props.bot.environmentId, threadId },
      });
    });
  };
  if (kind === "sideChat") {
    return (
      <Button
        size="micro"
        variant="ghost-muted"
        onClick={onOpen}
        data-chat-bot-side-chat={props.deliveryId}
      >
        <MessagesSquareIcon aria-hidden className="size-3" />
        {m(CHAT_BOT_COPY.openSideChat)}
      </Button>
    );
  }
  return (
    <Button size="micro" variant={kind === "review" ? "outline" : "ghost-muted"} onClick={onOpen}>
      {m(kind === "review" ? CHAT_BOT_COPY.reviewApproval : CHAT_BOT_COPY.openRequest)}
    </Button>
  );
}

/** One AI request that failed under the message that woke it, or its retry while it runs. */
function BotFailureNote(props: {
  readonly summary: ChatConversationSummary;
  readonly notice: ChatBotFailureNotice;
}) {
  const m = useMessages();
  const selfId = useChatSelfId();
  const access = useGroupAccess(props.summary);
  const group = useChatGroupBots(props.summary);
  const connected = useConnectedEnvironmentIds();
  const retry = useAtomCommand(chat.retryBotDelivery, { reportFailure: false });
  const cancel = useAtomCommand(chat.cancelBotDelivery, { reportFailure: false });
  const [busy, setBusy] = useState(false);
  const { notice } = props;
  const { delivery, failure } = notice;
  const bot = group.bots.find((item) => item.id === delivery.botId);
  const failed = notice.phase === "failed";
  const { text, waiting } = chatBotFailureNoteText(notice, bot, selfId, m);
  const canReview =
    waiting &&
    chatCanReviewApproval(delivery, bot, selfId) &&
    bot !== undefined &&
    connected.includes(bot.environmentId);
  const onRetry = () => {
    setBusy(true);
    void retry({ conversationId: props.summary.id, deliveryId: delivery.id }).then((result) => {
      setBusy(false);
      reportChatResult(result);
    });
  };
  return (
    <div
      role="status"
      className="inline-flex max-w-full flex-col gap-1 rounded-lg border border-border bg-card px-3 py-1.5 text-xs text-muted-foreground"
      data-chat-bot-failure={delivery.id}
      data-phase={notice.phase}
    >
      <div className="flex flex-wrap items-center gap-2">
        {failed ? (
          <AlertCircleIcon aria-hidden className="size-3.5 text-destructive" />
        ) : waiting ? (
          <AlertTriangleIcon aria-hidden className="size-3.5 text-warning-foreground" />
        ) : (
          <RotateCwIcon aria-hidden className="size-3.5" />
        )}
        <span className="font-medium text-foreground">{text}</span>
        {notice.canRetry ? (
          <Button size="micro" variant="outline" disabled={busy} onClick={onRetry}>
            {m(CHAT_BOT_COPY.retry)}
          </Button>
        ) : null}
        {/* The retry's own work row is left out of the timeline's end: stopping it is here. */}
        {!failed && chatCanCancelDelivery(delivery, bot, selfId, access) ? (
          <Button
            size="micro"
            variant="outline"
            onClick={() =>
              void cancel({ conversationId: props.summary.id, deliveryId: delivery.id }).then(
                reportChatResult,
              )
            }
          >
            {m(waiting ? CHAT_BOT_COPY.cancel : CHAT_BOT_COPY.stop)}
          </Button>
        ) : null}
        {canReview ? <OpenRequestButton bot={bot} deliveryId={delivery.id} kind="review" /> : null}
        {notice.canOpen && bot !== undefined && connected.includes(bot.environmentId) ? (
          <OpenRequestButton bot={bot} deliveryId={delivery.id} />
        ) : null}
      </div>
      {canReview ? (
        <FwaiGroupConfirmCards environmentId={bot.environmentId} deliveryId={delivery.id} />
      ) : null}
      {failure !== undefined ? (
        <div className="flex min-w-0 flex-col gap-0.5">
          <span className="text-pretty">{chatBotFailureReasonText(failure.reason, m)}</span>
          {failure.detail !== undefined ? (
            <span className="font-mono text-2xs break-all">{failure.detail}</span>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/**
 * Under the message that woke them: AI requests that failed, with why, retry and open for whoever
 * may; and a retry while it runs. Drawn from the group's deliveries, never a message.
 */
export function BotFailureNotices(props: {
  readonly summary: ChatConversationSummary;
  readonly notices: ReadonlyArray<ChatBotFailureNotice> | undefined;
  readonly centered?: boolean;
}) {
  if (props.notices === undefined || props.notices.length === 0) return null;
  return (
    <div
      className={cn(
        "mt-1 flex flex-col gap-1",
        props.centered === true ? "items-center self-center" : "items-start pl-11",
      )}
      data-chat-bot-failures=""
    >
      {props.notices.map((notice) => (
        <BotFailureNote key={notice.delivery.id} summary={props.summary} notice={notice} />
      ))}
    </div>
  );
}

/**
 * Under the message that woke them: AIs whose request waits while they are offline, for whoever
 * asked and the AI's owner. Drawn from the group's deliveries, never a message.
 */
export function BotOfflineNotices(props: {
  readonly notices: ReadonlyArray<ChatBotOfflineNotice> | undefined;
  readonly centered?: boolean;
}) {
  const m = useMessages();
  const { environments } = useEnvironments();
  if (props.notices === undefined || props.notices.length === 0) return null;
  // The owner's own environment list names it; a shared one is someone else's.
  const labelOf = (environmentId: EnvironmentId) =>
    environments.find(
      (environment) =>
        environment.environmentId === environmentId && !isSharedEnvironmentEntry(environment.entry),
    )?.label ?? null;
  return (
    <div
      className={cn(
        "mt-1 flex flex-col gap-0.5",
        props.centered === true ? "items-center self-center" : "items-start pl-11",
      )}
      data-chat-bot-offline-notes=""
    >
      {props.notices.map((notice) => (
        <span
          key={notice.bot.id}
          role="status"
          className="inline-flex max-w-full items-start gap-1.5 text-xs text-muted-foreground"
          data-kind={notice.kind}
        >
          <WifiOffIcon aria-hidden className="mt-px size-3.5 shrink-0" />
          <span className="text-pretty">
            {chatBotOfflineNoteText(notice, labelOf(notice.bot.environmentId), m)}
          </span>
        </span>
      ))}
    </div>
  );
}

/** Under the sender's own message: the AIs it named that did not run, and only that. */
export function BotMentionNotices(props: {
  readonly summary: ChatConversationSummary;
  readonly notices: ReadonlyArray<RelayChatConversations.ChatBotMentionNotice>;
}) {
  const m = useMessages();
  const group = useChatGroupBots(props.summary);
  if (props.notices.length === 0) return null;
  return (
    <div className="mt-1 flex flex-col items-start gap-0.5" data-chat-bot-notices="">
      {props.notices.map((notice) => {
        const text = chatBotMentionNoticeText(
          notice.outcome,
          group.bots.find((bot) => bot.id === notice.botId)?.name ?? "AI",
          m,
        );
        return text === null ? null : (
          <span key={notice.botId} className="text-xs text-muted-foreground">
            {text}
          </span>
        );
      })}
    </div>
  );
}

// Adding an AI.

function OptionCard(props: {
  readonly selected: boolean;
  readonly title: string;
  readonly detail?: string;
  readonly onSelect: () => void;
  readonly children?: React.ReactNode;
}) {
  return (
    <div
      role="radio"
      aria-checked={props.selected}
      tabIndex={0}
      onClick={props.onSelect}
      onKeyDown={(event) => {
        // Keys typed in a picker inside the card (its popup is portaled) bubble here too.
        if (event.target !== event.currentTarget) return;
        if (event.key === " " || event.key === "Enter") {
          event.preventDefault();
          props.onSelect();
        }
      }}
      className={cn(
        "flex cursor-pointer gap-2.5 rounded-lg border px-3 py-2.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
        props.selected ? "border-primary/60 bg-primary/5" : "border-border hover:bg-accent",
      )}
    >
      <span
        aria-hidden
        className={cn(
          "mt-0.5 size-3.5 shrink-0 rounded-full border",
          props.selected ? "border-4 border-primary" : "border-input",
        )}
      />
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-medium">{props.title}</span>
        {props.detail !== undefined ? (
          <span className="block text-xs text-muted-foreground">{props.detail}</span>
        ) : null}
        {props.children}
      </span>
    </div>
  );
}

function Field(props: { readonly label: string; readonly children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-1.5">
      <span className="text-xs font-medium text-muted-foreground">{props.label}</span>
      {props.children}
    </div>
  );
}

/** What the owner tells the AI it is for, with its length, and whether members read it. */
function InstructionsField(props: {
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly visible: boolean;
  readonly onVisibleChange: (visible: boolean) => void;
  readonly action?: React.ReactNode;
}) {
  const m = useMessages();
  return (
    <Field label={m(CHAT_BOT_COPY.instructions)}>
      <Textarea
        aria-label={m(CHAT_BOT_COPY.instructions)}
        placeholder={m(CHAT_BOT_COPY.instructionsPlaceholder)}
        maxLength={CHAT_BOT_INSTRUCTIONS_MAX_LENGTH}
        rows={3}
        value={props.value}
        onChange={(event) => props.onChange(event.target.value)}
      />
      <div className="flex items-center justify-between gap-3">
        <label className="flex items-center gap-2 text-xs text-muted-foreground">
          <Switch size="sm" checked={props.visible} onCheckedChange={props.onVisibleChange} />
          {m(CHAT_BOT_COPY.instructionsPublic)}
        </label>
        <span className="flex items-center gap-2">
          <span className="text-2xs text-muted-foreground tabular-nums">
            {props.value.length}/{CHAT_BOT_INSTRUCTIONS_MAX_LENGTH}
          </span>
          {props.action}
        </span>
      </div>
    </Field>
  );
}

/** Name it, choose the environment it runs on and its thread; registered by that environment. */
function AddBotDialog(props: {
  readonly summary: ChatConversationSummary;
  readonly onClose: () => void;
}) {
  const m = useMessages();
  const own = useOwnEnvironments();
  const first = own[0]?.environmentId;
  if (first === undefined) {
    return (
      <DialogShell
        title={m(CHAT_BOT_COPY.addAiTitle)}
        description={m(CHAT_BOT_COPY.noOwnEnvironment)}
        onClose={props.onClose}
        footer={
          <Button size="sm" onClick={props.onClose}>
            {m(CHAT_BOT_COPY.done)}
          </Button>
        }
      />
    );
  }
  return <AddBotForm {...props} own={own} initialEnvironmentId={first} />;
}

function AddBotForm(props: {
  readonly summary: ChatConversationSummary;
  readonly onClose: () => void;
  readonly own: ReturnType<typeof useOwnEnvironments>;
  readonly initialEnvironmentId: EnvironmentId;
}) {
  const m = useMessages();
  const { own } = props;
  const isExternal = useExternalCheck();
  const selfId = useChatSelfId();
  const bind = useAtomCommand(serverEnvironment.bindChatBot, { reportFailure: false });
  const { openScratchProject } = useScratchProject();
  const [name, setName] = useState("");
  const [instructions, setInstructions] = useState("");
  const [instructionsPublic, setInstructionsPublic] = useState(true);
  const [environmentId, setEnvironmentId] = useState<EnvironmentId>(props.initialEnvironmentId);
  const [mode, setMode] = useState<"new" | "existing">("new");
  const [projectChoice, setProjectChoice] = useState<ChatBotProjectChoice | null>(null);
  // A project "Add project" handed back, until it reaches this client.
  const [handedBack, setHandedBack] = useState<ProjectId | null>(null);
  const [threadChoice, setThreadChoice] = useState<ThreadId | null>(null);
  const [threadQuery, setThreadQuery] = useState("");
  // The owner's model for a new thread; the environment's pick while none, or while it cannot run.
  const [modelPick, setModelPick] = useState<ModelSelection | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const access = useGroupAccess(props.summary);
  const groupCap = useChatGroupBots(props.summary).botCap;
  // An environment of the owner's, so its ceiling can be read and added to.
  const machine = useMachineCeiling(environmentId, true);
  const ceilingLoading = machine.ceiling === undefined;
  const grantBase = chatBotNewGrantBase(access, groupCap, machine.ceiling ?? null);
  const [grantDraft, setGrantDraft] = useState(() => chatBotGrantDraft(grantBase));
  const others = props.summary.members.filter(
    (member) => member.state === "active" && member.userId !== selfId,
  );
  const botState = useAtomValue(chatBotsState.stateAtom(environmentId));
  const tunnel = botState?.tunnel === true;
  const projects = useChatBotProjects(
    environmentId,
    projectChoice?.kind === "project" ? projectChoice.projectId : null,
  );
  if (handedBack !== null && projects.projectIds.has(handedBack)) setHandedBack(null);
  const project = resolveChatBotProjectChoice(projectChoice, projects, handedBack);
  const newThreadModel = useChatBotNewThreadModel(
    environmentId,
    project?.kind === "project" ? project.projectId : null,
    modelPick,
  );
  const bound = chatBotBoundThreadIds(botState?.bots ?? [], props.summary.id);
  const threads = useChatBotThreads({
    environmentId,
    boundThreadIds: bound,
    choice: threadChoice,
    query: threadQuery,
    active: mode === "existing",
  });
  const threadId = threads.chosen?.id ?? null;
  const addingProject = useAddProjectHandBack(environmentId, (projectId) => {
    setMode("new");
    setProjectChoice({ kind: "project", projectId });
    setHandedBack(projectId);
  });
  // Escape closes an open picker, not the dialog: Base UI hands the dialog that key first.
  const [openPicker, setOpenPicker] = useState<"project" | "model" | "thread" | null>(null);
  const escapeTaken = () => {
    if (openPicker === null) return false;
    setOpenPicker(null);
    return true;
  };
  const external = chatExternalCount(props.summary.members, selfId, isExternal);
  const ceilingAdds = chatBotGrantCeilingAdds(grantDraft, grantBase);
  const ready =
    name.trim().length > 0 &&
    tunnel &&
    !ceilingLoading &&
    (mode === "new" ? project !== null : threadId !== null);
  const submit = async () => {
    if (!ready || busy) return;
    setBusy(true);
    setError(null);
    const projectId =
      mode !== "new" || project === null
        ? null
        : project.kind === "project"
          ? project.projectId
          : ((await openScratchProject(environmentId))?.id ?? null);
    if (mode === "new" && projectId === null) {
      setBusy(false);
      return;
    }
    const write = chatBotGrantWriteOf(grantDraft, grantBase);
    const result = await bind({
      environmentId,
      input: {
        conversationId: props.summary.id,
        name: name.trim(),
        thread:
          mode === "new"
            ? {
                kind: "new",
                projectId: projectId!,
                ...(newThreadModel.explicit === null
                  ? {}
                  : { modelSelection: newThreadModel.explicit }),
              }
            : { kind: "existing", threadId: threadId! },
        ...(instructions.trim().length === 0 ? {} : { instructions: instructions.trim() }),
        ...(instructionsPublic ? {} : { instructionsPublic: false }),
        policy: chatBotPolicyOfWrite(write.policy, write.grant),
        grant: write.grant,
        ...(write.confirmHighRisk.length === 0 ? {} : { confirmHighRisk: write.confirmHighRisk }),
        ...(write.ceilingAdd === null ? {} : { machineCeilingAdd: write.ceilingAdd }),
      },
    });
    setBusy(false);
    if (result._tag === "Failure") {
      const failure = squashAtomCommandFailure(result) as { readonly reason?: unknown };
      setError(
        typeof failure?.reason === "string"
          ? chatBindFailureText(failure.reason as never, m)
          : chatBindFailureText("failed", m),
      );
      return;
    }
    // The relay's "added" message refreshes the group; this environment's AIs are read now.
    bumpBotEnvironment(environmentId);
    if (write.ceilingAdd !== null) void machine.refresh();
    props.onClose();
  };
  const environmentLabel = (id: EnvironmentId) =>
    own.find((environment) => environment.environmentId === id)?.label ?? "";
  return (
    <DialogShell
      title={m(CHAT_BOT_COPY.addAiTitle)}
      description={chatBotCopy.addDetail(props.summary.title ?? m(CHAT_COPY.group), m)}
      onClose={props.onClose}
      busy={busy}
      hidden={addingProject.hidden}
      escapeTaken={escapeTaken}
      className="max-w-lg"
      footer={
        <>
          <Button variant="outline" size="sm" disabled={busy} onClick={props.onClose}>
            {m(CHAT_COPY.cancel)}
          </Button>
          <Button size="sm" disabled={!ready || busy} onClick={() => void submit()}>
            {m(
              busy
                ? CHAT_BOT_COPY.adding
                : ceilingAdds === null
                  ? CHAT_BOT_COPY.add
                  : CHAT_BOT_GRANT_COPY.addAddingToCeiling,
            )}
          </Button>
        </>
      }
    >
      <form
        className="flex flex-col gap-4"
        data-chat-add-bot=""
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <Field label={m(CHAT_BOT_COPY.aiName)}>
          <Input
            autoFocus
            aria-label={m(CHAT_BOT_COPY.aiName)}
            placeholder={m(CHAT_BOT_COPY.aiNamePlaceholder)}
            maxLength={40}
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
        </Field>
        <InstructionsField
          value={instructions}
          onChange={setInstructions}
          visible={instructionsPublic}
          onVisibleChange={setInstructionsPublic}
        />
        <Field label={m(CHAT_BOT_COPY.runsOn)}>
          {
            <Select
              value={environmentId}
              onValueChange={(value) => {
                if (value !== null) {
                  setEnvironmentId(value as EnvironmentId);
                  setProjectChoice(null);
                  setHandedBack(null);
                  setThreadChoice(null);
                  setThreadQuery("");
                  // MCP servers are each environment's own, and so is what ★ adds confirmed.
                  setGrantDraft((draft) =>
                    chatBotGrantDraftWithoutUnconfirmed(
                      { ...draft, mcpServers: [], confirmed: [] },
                      grantBase,
                    ),
                  );
                }
              }}
            >
              <SelectTrigger aria-label={m(CHAT_BOT_COPY.runsOn)} size="sm">
                <SelectValue>{environmentLabel(environmentId)}</SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {own.map((environment) => (
                  <EnvironmentOption
                    key={environment.environmentId}
                    environmentId={environment.environmentId}
                    label={environment.label}
                  />
                ))}
              </SelectPopup>
            </Select>
          }
          {botState !== null && !tunnel ? (
            <p role="alert" className="text-xs text-warning-foreground">
              {m(CHAT_BOT_COPY.noTunnelHint)}
            </p>
          ) : null}
        </Field>
        <div role="radiogroup" aria-label={m(CHAT_BOT_COPY.thread)} className="flex flex-col gap-2">
          <span className="text-xs font-medium text-muted-foreground">
            {m(CHAT_BOT_COPY.thread)}
          </span>
          <OptionCard
            selected={mode === "new"}
            title={m(CHAT_BOT_COPY.newThread)}
            onSelect={() => setMode("new")}
          >
            {mode === "new" ? (
              <span className="mt-2 block" onClick={(event) => event.stopPropagation()}>
                <ChatBotProjectPicker
                  ariaLabel={m(CHAT_BOT_COPY.project)}
                  available={projects}
                  value={project}
                  onChange={setProjectChoice}
                  onAddProject={addingProject.open}
                  open={openPicker === "project"}
                  onOpenChange={(open) => setOpenPicker(open ? "project" : null)}
                />
                <ChatBotNewThreadModelField
                  environmentId={environmentId}
                  state={newThreadModel}
                  disabled={busy}
                  open={openPicker === "model"}
                  onOpenChange={(open) => setOpenPicker(open ? "model" : null)}
                  onPick={setModelPick}
                />
              </span>
            ) : null}
          </OptionCard>
          <OptionCard
            selected={mode === "existing"}
            title={m(CHAT_BOT_COPY.existingThread)}
            detail={m(CHAT_BOT_COPY.existingThreadDetail)}
            onSelect={() => setMode("existing")}
          >
            {mode === "existing" ? (
              <span className="mt-2 block" onClick={(event) => event.stopPropagation()}>
                <ChatBotThreadPicker
                  environmentId={environmentId}
                  ariaLabel={m(CHAT_BOT_COPY.thread)}
                  emptyText={m(CHAT_BOT_COPY.noThreads)}
                  threads={threads}
                  query={threadQuery}
                  onQueryChange={setThreadQuery}
                  onChange={setThreadChoice}
                  open={openPicker === "thread"}
                  onOpenChange={(open) => setOpenPicker(open ? "thread" : null)}
                />
              </span>
            ) : null}
          </OptionCard>
        </div>
        <MentionPolicyField
          policy={grantDraft}
          members={others}
          disabled={busy}
          onChange={(change) => setGrantDraft((draft) => ({ ...draft, ...change }))}
        />
        <div className="flex flex-col gap-1.5">
          <span className="text-xs font-medium text-muted-foreground">
            {m(CHAT_BOT_GRANT_COPY.permissions)}
          </span>
          {ceilingLoading ? (
            <p className="text-xs text-muted-foreground" data-chat-bot-permissions-loading="">
              {m(CHAT_BOT_GRANT_COPY.loading)}
            </p>
          ) : (
            <BotGrantEditor
              draft={grantDraft}
              base={grantBase}
              environmentId={environmentId}
              onChange={setGrantDraft}
              disabled={busy}
            />
          )}
        </div>
        <div className="flex gap-2 rounded-lg border border-warning/40 bg-warning/8 px-3 py-2.5 text-xs text-warning-foreground">
          <AlertTriangleIcon
            aria-hidden
            className="mt-0.5 size-3.5 shrink-0 text-warning-foreground"
          />
          <span>
            {chatBotRiskNoteText(grantDraft.runtimeMode, m)}
            {external > 0 ? ` ${chatBotCopy.externalMembers(external, m)}` : ""}
          </span>
        </div>
        {ceilingAdds === null ? null : (
          <p
            role="note"
            className="rounded-lg border border-warning/40 bg-warning/8 px-3 py-2.5 text-xs text-warning-foreground"
            data-chat-add-bot-ceiling-adds=""
          >
            {chatBotCeilingCopy.addsOnAdd(
              environmentLabel(environmentId) || environmentId,
              chatBotCeilingAddsText(ceilingAdds, m),
              m,
            )}
          </p>
        )}
        {error !== null ? (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        ) : null}
      </form>
    </DialogShell>
  );
}

/**
 * "Add project" from the dialog: the command palette's add-project flow on this environment, the
 * dialog hidden meanwhile and back with its fields when the palette closes, however it ends.
 */
function useAddProjectHandBack(
  environmentId: EnvironmentId,
  onProject: (projectId: ProjectId) => void,
) {
  const [session, setSession] = useState<number | null>(null);
  const paletteSession = useCommandPaletteStore((state) => (state.open ? state.session : null));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- ends the palette's hand-back when the dialog goes, so a later project reaches nobody
  useEffect(() => {
    if (session === null) return;
    return () => releaseProjectHandBack(session);
  }, [session]);
  return {
    hidden: session !== null && paletteSession === session,
    open: () => {
      // The dialog stays hidden until the palette closes, so its environment cannot change.
      const opened = openAddProjectForHandBack(environmentId, (projectRef) =>
        onProject(projectRef.projectId),
      );
      if (opened !== null) setSession(opened);
    },
  };
}

/** One environment in the picker, with "fwai Connect is off" when it cannot take an AI. */
function EnvironmentOption(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}) {
  const m = useMessages();
  const state = useAtomValue(chatBotsState.stateAtom(props.environmentId));
  return (
    <SelectItem value={props.environmentId}>
      {props.label}
      {state !== null && !state.tunnel ? (
        <span className="text-muted-foreground"> · {m(CHAT_BOT_COPY.noTunnel)}</span>
      ) : null}
    </SelectItem>
  );
}

// Its settings.

function SettingRow(props: { readonly label: string; readonly children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-1.5">
      <span className="text-xs font-medium text-muted-foreground">{props.label}</span>
      {props.children}
    </div>
  );
}

/** Who may wake the AI: everyone, the owner's organization, or chosen people. */
function MentionPolicyField(props: {
  readonly policy: Pick<ChatBotPolicy, "mentionPolicy" | "selectedUserIds">;
  readonly members: ReadonlyArray<ChatConversationSummary["members"][number]>;
  readonly disabled?: boolean;
  readonly onChange: (
    change: Pick<ChatBotPolicy, "mentionPolicy"> | Pick<ChatBotPolicy, "selectedUserIds">,
  ) => void;
}) {
  const m = useMessages();
  const { policy } = props;
  return (
    <SettingRow label={m(CHAT_BOT_COPY.whoCanMention)}>
      <ToggleGroup
        aria-label={m(CHAT_BOT_COPY.whoCanMention)}
        value={[policy.mentionPolicy]}
        disabled={props.disabled}
        onValueChange={(next) => {
          const picked = CHAT_BOT_MENTION_POLICIES.find((option) => option === next[0]);
          if (picked !== undefined && picked !== policy.mentionPolicy) {
            props.onChange({ mentionPolicy: picked as ChatBotMentionPolicy });
          }
        }}
      >
        {CHAT_BOT_MENTION_POLICIES.map((option) => (
          <Toggle key={option} value={option}>
            {chatBotMentionPolicyText(option, m)}
          </Toggle>
        ))}
      </ToggleGroup>
      {policy.mentionPolicy === "selected" ? (
        <ul className="flex max-h-36 flex-col overflow-y-auto rounded-lg border border-border p-1">
          {props.members.map((member) => {
            const chosen = policy.selectedUserIds.includes(member.userId);
            const name = chatPersonName(member.username, m);
            return (
              <li key={member.userId} className="flex items-center gap-2 px-1.5 py-1 text-sm">
                <ChatAvatar userId={member.userId} name={name} size="sm" />
                <span className="min-w-0 flex-1 truncate">{name}</span>
                <Switch
                  size="sm"
                  aria-label={name}
                  checked={chosen}
                  disabled={props.disabled}
                  onCheckedChange={(checked) =>
                    props.onChange({
                      selectedUserIds: checked
                        ? [...policy.selectedUserIds, member.userId]
                        : policy.selectedUserIds.filter((id) => id !== member.userId),
                    })
                  }
                />
              </li>
            );
          })}
        </ul>
      ) : null}
    </SettingRow>
  );
}

/** Its permissions, who may mention it, pause; only its owner changes them. */
function BotSettingsDialog(props: {
  readonly summary: ChatConversationSummary;
  readonly bot: ChatBot;
  readonly onClose: () => void;
  readonly onRemove: () => void;
}) {
  const m = useMessages();
  const selfId = useChatSelfId();
  const access = useGroupAccess(props.summary);
  const group = useChatGroupBots(props.summary);
  const update = useAtomCommand(chat.updateBot, { reportFailure: false });
  const { bot } = props;
  // Someone who left, was removed, or whose group was dissolved only reads.
  const member = access.role !== null && props.summary.readonlyReason !== "dissolved";
  const editable = member && chatCanEditBot(bot, selfId) && bot.status !== "removed";
  const removable = member && chatCanRemoveBot(bot, selfId, access) && bot.status !== "removed";
  const setPolicy = (change: Partial<ChatBotPolicy>) =>
    void update({
      conversationId: props.summary.id,
      botId: bot.id,
      policy: { ...DEFAULT_CHAT_BOT_POLICY, ...bot.policy, ...change },
    }).then(reportChatResult);
  const activeMembers = props.summary.members.filter(
    (member) => member.state === "active" && member.userId !== bot.ownerUserId,
  );
  const [instructions, setInstructions] = useState(bot.instructions ?? "");
  const [savingInstructions, setSavingInstructions] = useState(false);
  const instructionsChanged = instructions.trim() !== (bot.instructions ?? "");
  const saveInstructions = async () => {
    setSavingInstructions(true);
    const result = await update({
      conversationId: props.summary.id,
      botId: bot.id,
      instructions: instructions.trim(),
    });
    setSavingInstructions(false);
    reportChatResult(result);
    if (result._tag === "Success") setInstructions(instructions.trim());
  };
  // Escape closes the open model picker, not the dialog, as in the add dialog.
  const [modelOpen, setModelOpen] = useState(false);
  const escapeTaken = () => {
    if (!modelOpen) return false;
    setModelOpen(false);
    return true;
  };
  return (
    <DialogShell
      escapeTaken={escapeTaken}
      title={
        <span className="flex items-center gap-2">
          <BotAvatar botId={bot.id} name={bot.name} size="md" />
          {bot.name}
        </span>
      }
      description={
        <>
          {chatBotOwnerText(bot, selfId, m)} · {chatBotStatusText(bot.status, m)}
          {editable ? null : (
            <>
              <br />
              {m(CHAT_BOT_COPY.onlyOwnerChanges)}
            </>
          )}
        </>
      }
      onClose={props.onClose}
      className="max-w-lg"
      footer={
        <div className="flex w-full items-center justify-between gap-2">
          {removable ? (
            <Button variant="destructive-outline" size="sm" onClick={props.onRemove}>
              {m(CHAT_BOT_COPY.removeFromGroup)}
            </Button>
          ) : (
            <span />
          )}
          <Button size="sm" onClick={props.onClose}>
            {m(CHAT_BOT_COPY.done)}
          </Button>
        </div>
      }
    >
      <div className="flex flex-col gap-4" data-chat-bot-settings={bot.id}>
        {editable ? (
          <InstructionsField
            value={instructions}
            onChange={setInstructions}
            visible={bot.instructionsPublic !== false}
            onVisibleChange={(visible) =>
              void update({
                conversationId: props.summary.id,
                botId: bot.id,
                instructionsPublic: visible,
              }).then(reportChatResult)
            }
            action={
              instructionsChanged ? (
                <Button
                  size="xs"
                  disabled={savingInstructions}
                  onClick={() => void saveInstructions()}
                >
                  {m(CHAT_COPY.save)}
                </Button>
              ) : null
            }
          />
        ) : bot.instructions ? (
          <SettingRow label={m(CHAT_BOT_COPY.instructions)}>
            <p
              className="max-h-48 overflow-y-auto text-sm break-words whitespace-pre-wrap"
              data-chat-bot-instructions=""
            >
              {bot.instructions}
            </p>
          </SettingRow>
        ) : null}
        {editable ? (
          <BotModelSetting bot={bot} selfId={selfId} open={modelOpen} onOpenChange={setModelOpen} />
        ) : null}
        {editable ? (
          <BotPermissionsSettings summary={props.summary} bot={bot} access={access} />
        ) : null}
        <MentionPolicyField
          policy={bot.policy}
          members={activeMembers}
          disabled={!editable}
          onChange={setPolicy}
        />
        <SettingRow label={m(CHAT_BOT_COPY.concurrentDeliveries)}>
          <ToggleGroup
            aria-label={m(CHAT_BOT_COPY.concurrentDeliveries)}
            value={[String(chatBotConcurrentDeliveries(bot.policy))]}
            disabled={!editable}
            onValueChange={(next) => {
              const picked = Number(next[0]);
              if (Number.isInteger(picked) && picked !== chatBotConcurrentDeliveries(bot.policy)) {
                setPolicy({ concurrentDeliveries: picked });
              }
            }}
          >
            {CHAT_BOT_CONCURRENCY_CHOICES.map((option) => (
              <Toggle key={option} value={option}>
                {option}
              </Toggle>
            ))}
          </ToggleGroup>
        </SettingRow>
        <SettingRow label={m(CHAT_BOT_COPY.scheduleDisplay)}>
          <ToggleGroup
            aria-label={m(CHAT_BOT_COPY.scheduleDisplay)}
            value={[chatBotScheduleDisplay(bot.policy)]}
            disabled={!editable}
            data-chat-bot-schedule-display=""
            onValueChange={(next) => {
              const picked = CHAT_BOT_SCHEDULE_DISPLAYS.find((option) => option === next[0]);
              if (picked !== undefined && picked !== chatBotScheduleDisplay(bot.policy)) {
                setPolicy({ scheduleDisplay: picked });
              }
            }}
          >
            {CHAT_BOT_SCHEDULE_DISPLAYS.map((option) => (
              <Toggle key={option} value={option}>
                {chatBotScheduleDisplayText(option, m)}
              </Toggle>
            ))}
          </ToggleGroup>
        </SettingRow>
        <label className="flex items-center justify-between gap-3 text-sm">
          {m(CHAT_BOT_COPY.pause)}
          <Switch
            checked={bot.status === "paused"}
            disabled={!editable || !chatBotPausable(bot.status)}
            onCheckedChange={(checked) =>
              void update({
                conversationId: props.summary.id,
                botId: bot.id,
                paused: checked,
              }).then(reportBotChange(bot.environmentId))
            }
          />
        </label>
        {editable ? <BotPermissionRequestsList bot={bot} botCap={group.botCap} /> : null}
      </div>
    </DialogShell>
  );
}

// The details card.

function statusClass(status: ChatBot["status"]) {
  return status === "active"
    ? "text-success-foreground"
    : status === "paused" || status === "offline"
      ? "text-muted-foreground"
      : "text-warning-foreground";
}

/** Reads the environment's group AIs again, so its thread header follows a change made here. */
function bumpBotEnvironment(environmentId: EnvironmentId) {
  appAtomRegistry.update(chatBotsState.versionAtom(environmentId), (version) => version + 1);
}

/** Reports a change to an AI and, once it took, refreshes what its environment shows. */
const reportBotChange =
  (environmentId: EnvironmentId) => (result: Parameters<typeof reportChatResult>[0]) => {
    reportChatResult(result);
    if (result._tag === "Success") bumpBotEnvironment(environmentId);
  };

type BotMenuDialog = "settings" | "remove" | null;

/**
 * What the caller may do to one AI: its settings (read-only for everyone but its owner), pause or
 * resume (its owner), remove (its owner and the group's owner and admins), and, for its owner on
 * a connected environment, its thread. `trigger` is what opens the menu.
 */
function BotActionsMenu(props: {
  readonly summary: ChatConversationSummary;
  readonly bot: ChatBot;
  readonly trigger: React.ReactElement;
  readonly label: string;
  readonly children: React.ReactNode;
}) {
  const m = useMessages();
  const navigate = useNavigate();
  const selfId = useChatSelfId();
  const access = useGroupAccess(props.summary);
  const connected = useConnectedEnvironmentIds();
  const update = useAtomCommand(chat.updateBot, { reportFailure: false });
  const removeBot = useAtomCommand(chat.removeBot, { reportFailure: false });
  const [dialog, setDialog] = useState<BotMenuDialog>(null);
  const { bot } = props;
  const member = access.role !== null && props.summary.readonlyReason !== "dissolved";
  const live = bot.status !== "removed";
  const editable = member && live && chatCanEditBot(bot, selfId);
  const removable = member && live && chatCanRemoveBot(bot, selfId, access);
  const pausable = editable && chatBotPausable(bot.status);
  const openable = live && chatCanEditBot(bot, selfId) && connected.includes(bot.environmentId);
  return (
    <>
      <Menu>
        <MenuTrigger render={props.trigger} aria-label={props.label}>
          {props.children}
        </MenuTrigger>
        <MenuPopup side="bottom" align="start">
          <MenuItem onClick={() => setDialog("settings")}>
            {m(editable ? CHAT_BOT_COPY.settings : CHAT_BOT_COPY.viewSettings)}
          </MenuItem>
          {pausable ? (
            <MenuItem
              onClick={() =>
                void update({
                  conversationId: props.summary.id,
                  botId: bot.id,
                  paused: bot.status !== "paused",
                }).then(reportBotChange(bot.environmentId))
              }
            >
              {m(bot.status === "paused" ? CHAT_BOT_COPY.resume : CHAT_BOT_COPY.pause)}
            </MenuItem>
          ) : null}
          {openable ? (
            <MenuItem
              onClick={() =>
                void navigate({
                  to: "/$environmentId/$threadId",
                  params: { environmentId: bot.environmentId, threadId: bot.threadId },
                })
              }
            >
              {m(CHAT_BOT_COPY.openThread)}
            </MenuItem>
          ) : null}
          {removable ? (
            <>
              <MenuSeparator />
              <MenuItem variant="destructive" onClick={() => setDialog("remove")}>
                {m(CHAT_BOT_COPY.removeFromGroup)}
              </MenuItem>
            </>
          ) : null}
        </MenuPopup>
      </Menu>
      {dialog === "settings" ? (
        <BotSettingsDialog
          summary={props.summary}
          bot={bot}
          onClose={() => setDialog(null)}
          onRemove={() => setDialog("remove")}
        />
      ) : dialog === "remove" ? (
        <ChatConfirmDialog
          title={chatBotCopy.removeTitle(bot.name, m)}
          detail={m(CHAT_BOT_COPY.removeDetail)}
          confirmLabel={m(CHAT_BOT_COPY.removeConfirm)}
          onConfirm={() =>
            removeBot({ conversationId: props.summary.id, botId: bot.id }).then(
              reportBotChange(bot.environmentId),
            )
          }
          onClose={() => setDialog(null)}
        />
      ) : null}
    </>
  );
}

/** Whose AI it is and, for its owner, the model it runs on now. */
function BotOwnerLine(props: { readonly bot: ChatBot; readonly selfId: string | null }) {
  const m = useMessages();
  const model = useChatBotModelLabel(props.bot, props.selfId);
  return (
    <span className="block truncate text-2xs text-muted-foreground" data-chat-bot-owner-line="">
      {chatBotOwnerText(props.bot, props.selfId, m)}
      {model === null ? null : ` · ${model}`}
    </span>
  );
}

/** The AIs and scheduled tasks of a group, with what the caller may do to each. */
export function GroupBotSections(props: {
  readonly summary: ChatConversationSummary;
  readonly member: boolean;
  readonly canSend: boolean;
}) {
  const m = useMessages();
  const selfId = useChatSelfId();
  const access = useGroupAccess(props.summary);
  const group = useChatGroupBots(props.summary);
  const setScheduleEnabled = useAtomCommand(chat.setBotScheduleEnabled, { reportFailure: false });
  const deleteSchedule = useAtomCommand(chat.deleteBotSchedule, { reportFailure: false });
  const [adding, setAdding] = useState(false);
  const [confirming, setConfirming] = useState<ChatBotSchedule | null>(null);
  const admin = chatGroupAllows(access, "chat.schedules.confirm");
  const live = chatLiveBots(group.bots);
  const canAdd = props.member && props.canSend && chatGroupAllows(access, "chat.bots.add");
  return (
    <>
      {live.length === 0 && !canAdd ? null : (
        <section className="border-t border-border p-1.5" data-chat-group-bots="">
          {live.length > 0 ? (
            <h3 className="px-1.5 py-1 text-xs font-medium text-muted-foreground">
              {m(CHAT_BOT_COPY.ais)} · {live.length}
            </h3>
          ) : null}
          <ul className="flex flex-col">
            {live.map((bot) => (
              <li
                key={bot.id}
                className="group/chat-member flex items-center gap-2 px-1.5 py-1"
                data-chat-bot={bot.id}
              >
                <BotAvatar botId={bot.id} name={bot.name} size="sm" />
                <span className="min-w-0 flex-1">
                  <span className="block truncate">{bot.name}</span>
                  <BotOwnerLine bot={bot} selfId={selfId} />
                </span>
                <span className={cn("text-2xs", statusClass(bot.status))}>
                  {chatBotStatusText(bot.status, m)}
                </span>
                <span className="flex opacity-0 group-focus-within/chat-member:opacity-100 group-any-hover/chat-member:opacity-100 has-data-popup-open:opacity-100 pointer-coarse:opacity-100">
                  <BotActionsMenu
                    summary={props.summary}
                    bot={bot}
                    label={`${m(CHAT_BOT_COPY.settings)}: ${bot.name}`}
                    trigger={<Button size="icon-xs" variant="ghost-muted" />}
                  >
                    <EllipsisIcon />
                  </BotActionsMenu>
                </span>
              </li>
            ))}
          </ul>
          {canAdd ? (
            <Button
              variant="ghost"
              className="w-full justify-start"
              onClick={() => setAdding(true)}
            >
              <BotIcon />
              {m(CHAT_BOT_COPY.addAi)}
            </Button>
          ) : null}
        </section>
      )}
      {group.schedules.length === 0 ? null : (
        <section className="border-t border-border p-1.5" data-chat-group-schedules="">
          <h3 className="px-1.5 py-1 text-xs font-medium text-muted-foreground">
            {m(CHAT_BOT_COPY.schedules)} · {group.schedules.length}
          </h3>
          <ul className="flex flex-col">
            {group.schedules.map((schedule) => {
              const bot = group.bots.find((item) => item.id === schedule.botId);
              const creator = props.summary.members.find(
                (member) => member.userId === schedule.creatorUserId,
              );
              const manage = props.member && chatCanManageSchedule(schedule, bot, selfId, access);
              const waiting = chatScheduleIsPending(schedule);
              const canConfirm = props.member && chatCanConfirmSchedule(schedule, access);
              const labels = [
                ...(schedule.enabled ? [] : [m(CHAT_BOT_COPY.scheduleOff)]),
                ...(waiting ? [m(CHAT_BOT_COPY.scheduleWaiting)] : []),
              ];
              const input = {
                conversationId: props.summary.id,
                botId: schedule.botId,
                scheduleId: schedule.id,
              };
              return (
                <li
                  key={`${schedule.botId}:${schedule.id}`}
                  className="flex items-center gap-2 px-1.5 py-1"
                  data-chat-schedule={schedule.id}
                >
                  <ClockIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 flex-1">
                    <span
                      className={cn("block truncate", !schedule.enabled && "text-muted-foreground")}
                    >
                      {schedule.name}
                      {labels.length === 0 || waiting ? null : ` · ${labels.join(" · ")}`}
                    </span>
                    {waiting ? (
                      <span className="block truncate text-2xs text-warning-foreground">
                        {labels.join(" · ")}
                      </span>
                    ) : null}
                    <span className="block truncate text-2xs text-muted-foreground">
                      {chatBotCopy.scheduleLine(
                        bot?.name ?? "AI",
                        schedule.schedule,
                        chatPersonName(creator?.username ?? null, m),
                        m,
                      )}
                    </span>
                    {schedule.prompt ? (
                      <span className="line-clamp-2 text-2xs break-words whitespace-pre-wrap text-muted-foreground">
                        {schedule.prompt}
                      </span>
                    ) : null}
                  </span>
                  {canConfirm ? (
                    <Button
                      size="icon-xs"
                      variant="ghost-muted"
                      aria-label={m(CHAT_BOT_COPY.confirmSchedule)}
                      onClick={() => setConfirming(schedule)}
                    >
                      <CheckIcon />
                    </Button>
                  ) : null}
                  {manage ? (
                    <>
                      <Button
                        size="icon-xs"
                        variant="ghost-muted"
                        aria-label={m(
                          schedule.enabled
                            ? CHAT_BOT_COPY.pauseSchedule
                            : CHAT_BOT_COPY.resumeSchedule,
                        )}
                        onClick={() =>
                          void setScheduleEnabled({ ...input, enabled: !schedule.enabled }).then(
                            reportChatResult,
                          )
                        }
                      >
                        {schedule.enabled ? <PauseIcon /> : <PlayIcon />}
                      </Button>
                      <Button
                        size="icon-xs"
                        variant="ghost-muted"
                        aria-label={m(
                          waiting && admin
                            ? CHAT_BOT_COPY.declineSchedule
                            : CHAT_BOT_COPY.deleteSchedule,
                        )}
                        onClick={() => void deleteSchedule(input).then(reportChatResult)}
                      >
                        <Trash2Icon />
                      </Button>
                    </>
                  ) : null}
                </li>
              );
            })}
          </ul>
        </section>
      )}
      {adding ? <AddBotDialog summary={props.summary} onClose={() => setAdding(false)} /> : null}
      {confirming === null ? null : (
        <ConfirmScheduleDialog
          summary={props.summary}
          schedule={confirming}
          botName={group.bots.find((item) => item.id === confirming.botId)?.name ?? "AI"}
          onClose={() => setConfirming(null)}
        />
      )}
    </>
  );
}

/** A group owner or admin reads the whole task before it may run. */
function ConfirmScheduleDialog(props: {
  readonly summary: ChatConversationSummary;
  readonly schedule: ChatBotSchedule;
  readonly botName: string;
  readonly onClose: () => void;
}) {
  const m = useMessages();
  const confirm = useAtomCommand(chat.confirmBotSchedule, { reportFailure: false });
  const [busy, setBusy] = useState(false);
  const { schedule } = props;
  const creator = props.summary.members.find((member) => member.userId === schedule.creatorUserId);
  const field = (label: string, value: string) => (
    <div className="flex flex-col gap-0.5">
      <span className="text-xs font-medium text-muted-foreground">{label}</span>
      <span className="text-sm break-words">{value}</span>
    </div>
  );
  return (
    <DialogShell
      title={m(CHAT_BOT_COPY.confirmScheduleTitle)}
      description={`${schedule.name} · ${props.botName}`}
      busy={busy}
      onClose={props.onClose}
      footer={
        <>
          <Button variant="outline" disabled={busy} onClick={props.onClose}>
            {m(CHAT_COPY.cancel)}
          </Button>
          <Button
            disabled={busy}
            data-chat-schedule-confirm=""
            onClick={() => {
              setBusy(true);
              void confirm({
                conversationId: props.summary.id,
                botId: schedule.botId,
                scheduleId: schedule.id,
                updatedAt: schedule.updatedAt,
              })
                .then(reportChatResult)
                .finally(() => {
                  setBusy(false);
                  props.onClose();
                });
            }}
          >
            {m(CHAT_BOT_COPY.confirmSchedule)}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        {field(m(CHAT_BOT_COPY.scheduleWhen), schedule.schedule)}
        {field(m(CHAT_BOT_COPY.scheduleMadeBy), chatPersonName(creator?.username ?? null, m))}
        <div className="flex flex-col gap-0.5">
          <span className="text-xs font-medium text-muted-foreground">
            {m(CHAT_BOT_COPY.schedulePrompt)}
          </span>
          <p
            className="max-h-64 overflow-y-auto rounded-md border border-border bg-muted/40 p-2 text-sm break-words whitespace-pre-wrap"
            data-chat-schedule-prompt=""
          >
            {schedule.prompt}
          </p>
        </div>
      </div>
    </DialogShell>
  );
}
