import {
  chatDayLabel,
  chatMentionSpans,
  chatMentionTargets,
  CHAT_MESSAGE_ACTION_COPY,
} from "@t3tools/client-runtime/state/chat";
import type { ChatBot, ChatConversationSummary, ChatMessage } from "@t3tools/contracts";
import { useLocale, useMessages } from "gt-react";
import type { MouseEvent, ReactNode } from "react";

import { useNowMinute } from "~/hooks/useNowMinute";
import { useClientSettings } from "~/hooks/useSettings";
import { cn } from "~/lib/utils";
import { formatChatTimestampTooltip, formatShortTimestamp } from "~/timestampFormat";
import { TimelineSystemDivider } from "../../components/chat/TimelineSystemDivider";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";

/** A message's time, its full date and time on hover. */
function ChatMessageTime(props: { readonly at: string; readonly className?: string }) {
  const m = useMessages();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  return (
    <SharedTooltipTrigger
      label={formatChatTimestampTooltip(props.at, timestampFormat, m)}
      render={
        <time
          dateTime={props.at}
          className={cn("text-xs text-muted-foreground tabular-nums", props.className)}
        />
      }
    >
      {formatShortTimestamp(props.at, timestampFormat)}
    </SharedTooltipTrigger>
  );
}

/**
 * One row of the timeline, laid out like Slack: an avatar and an author line ("name, badges,
 * time") start a run; later messages of the run keep only their text, with the time in the
 * avatar column on hover. `actions` floats over the row's top right corner.
 */
export function ChatMessageLayout(props: {
  readonly startsRun: boolean;
  readonly avatar: ReactNode;
  readonly author: ReactNode;
  /** After the time on the author line, muted: whose AI, how long it took. */
  readonly meta?: ReactNode;
  readonly at: string;
  readonly actions?: ReactNode;
  readonly focused?: boolean;
  /** The message the composer answers: marked as the row under the pointer is. */
  readonly replying?: boolean;
  readonly onClick?: ((event: MouseEvent<HTMLDivElement>) => void) | undefined;
  readonly children: ReactNode;
  readonly className?: string;
  readonly "data-chat-message"?: number;
  readonly "data-chat-bot-reply"?: number;
  readonly "data-chat-bot-delivery"?: string;
  readonly "data-chat-pending"?: string;
  readonly "data-phase"?: string;
}) {
  const {
    startsRun,
    avatar,
    author,
    meta,
    at,
    actions,
    focused,
    replying,
    onClick,
    children,
    className,
    ...data
  } = props;
  return (
    <div
      {...data}
      onClick={onClick}
      data-chat-run-start={startsRun ? "" : undefined}
      data-chat-replying={replying ? "" : undefined}
      className={cn(
        "group/message relative -mx-2 flex items-start gap-3 rounded-lg px-2 transition-colors any-hover:hover:bg-accent/40",
        startsRun ? "mt-3 py-0.5" : "py-px",
        replying && "bg-accent/40",
        focused && "bg-warning/12 any-hover:hover:bg-warning/12",
        className,
      )}
    >
      {startsRun ? (
        <div className="flex w-8 shrink-0 justify-center">
          <span className="mt-0.5 flex">{avatar}</span>
        </div>
      ) : (
        // Out of the flow and on one line: the hover time never adds height to a joined row.
        <div className="relative w-8 shrink-0 self-stretch" data-chat-run-time="">
          <ChatMessageTime
            at={at}
            className="absolute top-1 right-0 text-2xs leading-normal whitespace-nowrap opacity-0 group-focus-within/message:opacity-100 group-any-hover/message:opacity-100"
          />
        </div>
      )}
      <div className="min-w-0 flex-1">
        {startsRun ? (
          <div className="flex flex-wrap items-baseline gap-x-1.5">
            {author}
            <ChatMessageTime at={at} />
            {meta !== undefined && meta !== null ? (
              <span className="text-xs text-muted-foreground">{meta}</span>
            ) : null}
          </div>
        ) : null}
        {children}
      </div>
      {actions !== undefined && actions !== null ? (
        <div
          className={cn(
            "absolute right-2 flex rounded-lg border border-border bg-popover p-0.5 shadow-sm",
            "opacity-0 focus-within:opacity-100 has-data-popup-open:opacity-100 group-any-hover/message:opacity-100 pointer-coarse:opacity-100",
            startsRun ? "-top-2" : "-top-1",
            "empty:hidden",
          )}
        >
          {actions}
        </div>
      ) : null}
    </div>
  );
}

/** A person's name on a message's author line: a size up from the text, and bold. */
export function ChatAuthorName(props: { readonly children: ReactNode }) {
  return (
    <span className="truncate text-base leading-5 font-semibold text-foreground">
      {props.children}
    </span>
  );
}

/** "(edited)" at the end of a changed message's text. */
export function ChatEditedMark() {
  const m = useMessages();
  return (
    <span className="ms-1 text-xs text-muted-foreground">{m(CHAT_MESSAGE_ACTION_COPY.edited)}</span>
  );
}

/**
 * A person's message text with the people and AIs it mentions marked; one naming the reader
 * stands out more.
 */
export function ChatMessageText(props: {
  readonly summary: ChatConversationSummary;
  readonly message: ChatMessage;
  readonly bots: ReadonlyArray<ChatBot>;
  readonly selfId: string | null;
}) {
  const { message } = props;
  const targets = chatMentionTargets(message.mentions, props.summary.members, props.bots);
  const spans = chatMentionSpans(message.body, targets, props.selfId);
  return (
    <div
      dir="auto"
      className="text-sm leading-normal whitespace-pre-wrap text-foreground wrap-anywhere"
    >
      {spans.map((span, index) =>
        span.kind === "text" ? (
          span.text
        ) : (
          <span
            // oxlint-disable-next-line react/no-array-index-key -- spans are cut from fixed text and never reorder
            key={index}
            data-chat-mention={span.self ? "self" : span.mention.kind}
            className={cn(
              "rounded px-1 font-medium",
              span.self ? "bg-warning/15 text-warning-foreground" : "bg-primary/10 text-primary",
            )}
          >
            {span.text}
          </span>
        ),
      )}
      {message.editedAt !== undefined ? <ChatEditedMark /> : null}
    </div>
  );
}

/** Between days: "Today", "Yesterday", or the date. */
export function ChatDayDivider(props: { readonly at: string }) {
  const m = useMessages();
  const locale = useLocale();
  const nowMinute = useNowMinute();
  return (
    <div className="mt-3" data-chat-day="">
      <TimelineSystemDivider
        label={chatDayLabel(props.at, Date.parse(`${nowMinute}:00.000Z`), m, locale)}
      />
    </div>
  );
}
