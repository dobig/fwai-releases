import {
  CHAT_MESSAGE_ACTION_COPY,
  chatDayLabel,
  chatMentionSpans,
  chatMentionTargets,
  chatSystemText,
} from "@t3tools/client-runtime/state/chat";
import type { ChatBot, ChatConversationSummary, ChatMessage } from "@t3tools/contracts";
import { useLocale, useMessages } from "gt-react-native";
import type { ReactNode } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { useNowMinuteMs } from "../../lib/clock";
import { chatShortTime } from "./chatTime";

/** The avatar column's width; content lines up after it and the gap. */
export const CHAT_AVATAR_COLUMN = 32;

/**
 * One row of the timeline, laid out like Slack: an avatar and an author line ("name, badges,
 * time") start a run; later messages of the run keep only their text, under the same column.
 */
export function ChatRowLayout(props: {
  readonly startsRun: boolean;
  readonly avatar: ReactNode;
  readonly author: ReactNode;
  readonly at: string;
  readonly children: ReactNode;
}) {
  return (
    <View className="flex-row items-start gap-2.5">
      <View style={{ width: CHAT_AVATAR_COLUMN }}>{props.startsRun ? props.avatar : null}</View>
      <View className="min-w-0 flex-1">
        {props.startsRun ? (
          <View className="flex-row flex-wrap items-center gap-x-1.5">
            {props.author}
            <Text textRole="caption" className="text-foreground-muted">
              {chatShortTime(props.at)}
            </Text>
          </View>
        ) : null}
        {props.children}
      </View>
    </View>
  );
}

/** A name on a message's author line: a size up from the text, and bold. */
export function ChatAuthorName(props: { readonly children: string }) {
  return (
    <Text textRole="headline" numberOfLines={1} className="shrink font-t3-semibold text-foreground">
      {props.children}
    </Text>
  );
}

/**
 * A person's message text with the people and AIs it mentions marked, the reader more, and
 * "(edited)" after it. Not selectable: the row's long press opens the menu, which copies.
 */
export function ChatMessageText(props: {
  readonly summary: ChatConversationSummary;
  readonly message: ChatMessage;
  readonly bots: ReadonlyArray<ChatBot>;
  readonly selfId: string | null;
  readonly muted?: boolean;
}) {
  const m = useMessages();
  const { message } = props;
  const targets = chatMentionTargets(message.mentions, props.summary.members, props.bots);
  const spans = chatMentionSpans(message.body, targets, props.selfId);
  return (
    <Text
      selectable={false}
      textRole="body"
      className="text-foreground"
      style={props.muted ? { opacity: 0.6 } : undefined}
    >
      {spans.map((span, index) =>
        span.kind === "text" ? (
          span.text
        ) : (
          <Text
            // oxlint-disable-next-line react/no-array-index-key -- spans are cut from fixed text and never reorder
            key={index}
            // Takes the tap, so a tap on a name never answers the message.
            onPress={() => undefined}
            suppressHighlighting
            className={
              span.self
                ? "bg-warning font-t3-medium text-warning-foreground"
                : "bg-primary/10 font-t3-medium text-primary-text"
            }
          >
            {span.text}
          </Text>
        ),
      )}
      {message.editedAt !== undefined ? (
        <Text textRole="caption" className="text-foreground-muted">
          {` ${m(CHAT_MESSAGE_ACTION_COPY.edited)}`}
        </Text>
      ) : null}
    </Text>
  );
}

/** System messages in a row, as one centred line. */
export function ChatSystemRow(props: {
  readonly messages: ReadonlyArray<ChatMessage>;
  readonly selfId: string | null;
}) {
  const m = useMessages();
  return (
    <Text
      textRole="footnote"
      className="self-center px-4 pt-3 pb-1 text-center text-foreground-muted"
    >
      {props.messages
        .map((message) =>
          message.system === undefined
            ? message.body
            : chatSystemText(message.system, props.selfId, m),
        )
        .join(" · ")}
    </Text>
  );
}

/** Between days: "Today", "Yesterday", or the date, between two hairlines. */
export function ChatDayRow(props: { readonly at: string }) {
  const m = useMessages();
  const locale = useLocale();
  const nowMs = useNowMinuteMs();
  return (
    <View className="flex-row items-center gap-3 pt-4 pb-1">
      <View className="h-px flex-1 bg-border-subtle" />
      <Text textRole="caption" className="font-t3-medium text-foreground-muted">
        {chatDayLabel(props.at, nowMs, m, locale)}
      </Text>
      <View className="h-px flex-1 bg-border-subtle" />
    </View>
  );
}
