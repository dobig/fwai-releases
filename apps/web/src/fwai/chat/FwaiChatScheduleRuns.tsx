// fwai: a group scheduled task's card in the timeline, one line per run, and the dialog that
// opens a run in full or lists every run; or a run folded in place to a line of its own.
import {
  CHAT_COPY,
  CHAT_SCHEDULE_CARD_ROWS,
  CHAT_SCHEDULE_RUN_COPY,
  chatBotOwnerText,
  type ChatScheduleCard,
  chatScheduleCardHasMore,
  chatScheduleRunCopy,
  chatScheduleRunTime,
  chatScheduleRunTitle,
} from "@t3tools/client-runtime/state/chat";
import type { ChatConversationSummary, ChatMessage } from "@t3tools/contracts";
import { useLocale, useMessages } from "gt-react";
import { ChevronDownIcon, ChevronLeftIcon, ClockIcon } from "lucide-react";
import { useRef } from "react";

import { useNowMinute } from "~/hooks/useNowMinute";
import { useClientSettings } from "~/hooks/useSettings";
import { formatShortTimestamp } from "~/timestampFormat";
import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../../components/ui/dialog";
import { useChatSelfId } from "./chatPeople";
import { BotAuthor, BotAvatar, BotReplyRow, useChatGroupBots } from "./FwaiChatBots";
import { MessageActionsMenu } from "./FwaiChatMessageActions";
import { ChatMessageLayout } from "./FwaiChatMessageRow";

/** What the dialog shows: one run in full (`seq`), else every run of the task. */
export type ScheduleRunsOpen = { readonly scheduleId: string; readonly seq: number | null };

/** A run's line: the first line of its reply, whether its AI resolved it, and when it came. */
function RunLine(props: { readonly run: ChatMessage; readonly onOpen: () => void }) {
  const m = useMessages();
  const locale = useLocale();
  const nowMinute = useNowMinute();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const { run } = props;
  return (
    <li className="flex">
      <button
        type="button"
        onClick={props.onOpen}
        data-chat-schedule-run={run.seq}
        className="flex min-w-0 flex-1 items-center gap-3 px-3 py-1.5 text-start text-sm outline-none transition-colors any-hover:hover:bg-accent/50 focus-visible:bg-accent/50"
      >
        <span
          dir="auto"
          className={
            run.botResolved === undefined
              ? "min-w-0 flex-1 truncate text-foreground"
              : "min-w-0 flex-1 truncate text-muted-foreground"
          }
        >
          {chatScheduleRunTitle(run, m)}
        </span>
        {run.botResolved === undefined ? null : (
          <Badge variant="outline" size="sm" data-chat-schedule-run-resolved={run.seq}>
            {m(CHAT_SCHEDULE_RUN_COPY.resolved)}
          </Badge>
        )}
        <time
          dateTime={run.createdAt}
          className="shrink-0 text-xs text-muted-foreground tabular-nums"
        >
          {chatScheduleRunTime(
            run.createdAt,
            Date.parse(`${nowMinute}:00.000Z`),
            (iso) => formatShortTimestamp(iso, timestampFormat),
            m,
            locale,
          )}
        </time>
      </button>
    </li>
  );
}

/**
 * A run folded in place: its task, the first line of its reply, whether its AI resolved it and
 * when it came. Opens the run in full where it is, and folds it again from above it.
 */
export function ScheduleRunInlineLine(props: {
  readonly run: ChatMessage;
  readonly scheduleName: string;
  readonly expanded: boolean;
  readonly onToggle: () => void;
}) {
  const m = useMessages();
  const locale = useLocale();
  const nowMinute = useNowMinute();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const { run } = props;
  return (
    <button
      type="button"
      aria-expanded={props.expanded}
      onClick={props.onToggle}
      data-chat-schedule-inline={run.seq}
      className="flex w-full min-w-0 items-center gap-2 rounded-lg border border-border bg-card px-3 py-1.5 text-start text-sm outline-none transition-colors any-hover:hover:bg-accent/50 focus-visible:bg-accent/50"
    >
      <ClockIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
      <span className="max-w-[40%] min-w-0 shrink-0 truncate font-medium text-foreground">
        {props.scheduleName}
      </span>
      <span
        dir="auto"
        className={
          props.expanded
            ? "min-w-0 flex-1"
            : run.botResolved === undefined
              ? "min-w-0 flex-1 truncate text-foreground"
              : "min-w-0 flex-1 truncate text-muted-foreground"
        }
      >
        {props.expanded ? null : chatScheduleRunTitle(run, m)}
      </span>
      {run.botResolved === undefined ? null : (
        <Badge variant="outline" size="sm" data-chat-schedule-run-resolved={run.seq}>
          {m(CHAT_SCHEDULE_RUN_COPY.resolved)}
        </Badge>
      )}
      <time
        dateTime={run.createdAt}
        className="shrink-0 text-xs text-muted-foreground tabular-nums"
      >
        {chatScheduleRunTime(
          run.createdAt,
          Date.parse(`${nowMinute}:00.000Z`),
          (iso) => formatShortTimestamp(iso, timestampFormat),
          m,
          locale,
        )}
      </time>
      <ChevronDownIcon
        aria-hidden
        className={
          props.expanded
            ? "size-3.5 shrink-0 rotate-180 text-muted-foreground"
            : "size-3.5 shrink-0 text-muted-foreground"
        }
      />
    </button>
  );
}

/** A run folded in place, under the AI that ran it. */
export function ScheduleRunFoldedRow(props: {
  readonly summary: ChatConversationSummary;
  readonly message: ChatMessage;
  readonly scheduleName: string;
  readonly focused: boolean;
  readonly onExpand: () => void;
}) {
  const selfId = useChatSelfId();
  const m = useMessages();
  const { message } = props;
  const bot = useChatGroupBots(props.summary).bots.find((item) => item.id === message.authorId);
  const name = bot?.name ?? message.authorUsername ?? "AI";
  return (
    <ChatMessageLayout
      startsRun
      at={message.createdAt}
      avatar={<BotAvatar botId={message.authorId} name={name} size="row" />}
      author={<BotAuthor summary={props.summary} bot={bot} fallbackName={name} />}
      meta={bot === undefined ? null : `· ${chatBotOwnerText(bot, selfId, m)}`}
      focused={props.focused}
      data-chat-message={message.seq}
    >
      <div className="mt-1 max-w-xl">
        <ScheduleRunInlineLine
          run={message}
          scheduleName={props.scheduleName}
          expanded={false}
          onToggle={props.onExpand}
        />
      </div>
    </ChatMessageLayout>
  );
}

/** A bordered list of runs under the task's name; the timeline's card and the dialog's list. */
function RunList(props: {
  readonly card: ChatScheduleCard<ChatMessage>;
  readonly runs: ReadonlyArray<ChatMessage>;
  readonly header: boolean;
  readonly onOpen: (seq: number) => void;
  readonly onSeeAll?: () => void;
}) {
  const m = useMessages();
  const { card } = props;
  return (
    <div
      className="mt-1 overflow-hidden rounded-lg border border-border bg-card"
      data-chat-schedule-runs={card.scheduleId}
    >
      {props.header ? (
        <div className="flex items-center gap-2 border-b border-border px-3 py-1.5 text-xs">
          <ClockIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1 truncate font-medium text-foreground">
            {card.scheduleName}
          </span>
          {card.answered ? null : (
            <span className="shrink-0 text-muted-foreground tabular-nums">
              {chatScheduleRunCopy.runCount(card.runs.length, m)}
            </span>
          )}
        </div>
      ) : null}
      <ul className="flex flex-col py-0.5">
        {props.runs.map((run) => (
          <RunLine key={run.seq} run={run} onOpen={() => props.onOpen(run.seq)} />
        ))}
      </ul>
      {props.onSeeAll !== undefined ? (
        <button
          type="button"
          onClick={props.onSeeAll}
          className="w-full border-t border-border px-3 py-1.5 text-start text-xs font-medium text-muted-foreground outline-none transition-colors any-hover:hover:bg-accent/50 any-hover:hover:text-foreground focus-visible:bg-accent/50"
        >
          {m(CHAT_SCHEDULE_RUN_COPY.seeAll)}
        </button>
      ) : null}
    </div>
  );
}

/**
 * A scheduled task in the timeline, under the AI that runs it: its name, how many open runs are
 * loaded and its newest ones, one line each. An answered run's card lists only that run.
 */
export function ScheduleCardRow(props: {
  readonly summary: ChatConversationSummary;
  readonly message: ChatMessage;
  readonly card: ChatScheduleCard<ChatMessage>;
  readonly focused: boolean;
  readonly onOpen: (open: ScheduleRunsOpen) => void;
}) {
  const selfId = useChatSelfId();
  const m = useMessages();
  const { message, card } = props;
  const bot = useChatGroupBots(props.summary).bots.find((item) => item.id === message.authorId);
  const name = bot?.name ?? message.authorUsername ?? "AI";
  const more = chatScheduleCardHasMore(card);
  return (
    <ChatMessageLayout
      startsRun
      at={message.createdAt}
      avatar={<BotAvatar botId={message.authorId} name={name} size="row" />}
      author={<BotAuthor summary={props.summary} bot={bot} fallbackName={name} />}
      meta={bot === undefined ? null : `· ${chatBotOwnerText(bot, selfId, m)}`}
      focused={props.focused}
      data-chat-message={message.seq}
    >
      <div className="max-w-xl">
        <RunList
          card={card}
          runs={card.runs.slice(0, CHAT_SCHEDULE_CARD_ROWS)}
          header
          onOpen={(seq) => props.onOpen({ scheduleId: card.scheduleId, seq })}
          {...(more
            ? { onSeeAll: () => props.onOpen({ scheduleId: card.scheduleId, seq: null }) }
            : {})}
        />
      </div>
    </ChatMessageLayout>
  );
}

/**
 * One run in full, with what the reader may do to it, or every loaded run of the task, one line
 * each; more come in as the timeline loads earlier messages. A run of the task's card goes back
 * to the list.
 */
export function ScheduleRunsDialog(props: {
  readonly summary: ChatConversationSummary;
  readonly open: ScheduleRunsOpen;
  readonly scheduleName: string;
  /** The task's card, when it is loaded: its runs make the list. */
  readonly card: ChatScheduleCard<ChatMessage> | undefined;
  readonly messages: ReadonlyMap<number, ChatMessage>;
  readonly hasOlder: boolean;
  readonly loadingOlder: boolean;
  readonly onLoadOlder: () => void;
  readonly onOpen: (open: ScheduleRunsOpen) => void;
  readonly onClose: () => void;
}) {
  const m = useMessages();
  const selfId = useChatSelfId();
  // Set by Reply: the closing dialog hands focus to the composer, which now answers the run.
  const replied = useRef(false);
  const { open, card } = props;
  const run = open.seq === null ? undefined : props.messages.get(open.seq);
  const back =
    run !== undefined &&
    card !== undefined &&
    card.history.length > 1 &&
    card.history.some((item) => item.seq === run.seq);
  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) props.onClose();
      }}
    >
      <DialogPopup
        className="max-w-2xl"
        finalFocus={() => {
          if (!replied.current) return;
          replied.current = false;
          return document.querySelector<HTMLTextAreaElement>("[data-chat-composer-body] textarea");
        }}
      >
        <DialogHeader>
          <div className="flex min-w-0 items-center gap-1.5 pe-8">
            {back ? (
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label={m(CHAT_SCHEDULE_RUN_COPY.back)}
                onClick={() => props.onOpen({ scheduleId: open.scheduleId, seq: null })}
              >
                <ChevronLeftIcon />
              </Button>
            ) : null}
            <div className="min-w-0 flex-1">
              <DialogTitle>{props.scheduleName}</DialogTitle>
            </div>
          </div>
          {run === undefined && card !== undefined ? (
            <DialogDescription>
              {chatScheduleRunCopy.runCount(card.history.length, m)}
            </DialogDescription>
          ) : null}
        </DialogHeader>
        <DialogPanel>
          {run !== undefined ? (
            <div data-chat-schedule-run-full={run.seq}>
              <BotReplyRow
                summary={props.summary}
                message={run}
                messages={props.messages}
                actions={
                  <MessageActionsMenu
                    summary={props.summary}
                    message={run}
                    selfId={selfId}
                    onEdit={() => undefined}
                    onReply={() => {
                      replied.current = true;
                      props.onClose();
                    }}
                  />
                }
                hideTrigger
              />
            </div>
          ) : card !== undefined ? (
            <div className="flex flex-col" data-chat-schedule-history={card.scheduleId}>
              <RunList
                card={card}
                runs={card.history}
                header={false}
                onOpen={(seq) => props.onOpen({ scheduleId: card.scheduleId, seq })}
              />
              {props.hasOlder ? (
                <div className="flex justify-center pt-3">
                  <Button
                    size="xs"
                    variant="ghost-muted"
                    disabled={props.loadingOlder}
                    onClick={props.onLoadOlder}
                  >
                    {m(props.loadingOlder ? CHAT_COPY.loading : CHAT_COPY.loadEarlier)}
                  </Button>
                </div>
              ) : null}
            </div>
          ) : null}
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}
