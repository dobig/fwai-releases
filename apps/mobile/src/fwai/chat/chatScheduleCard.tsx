// fwai: a group scheduled task's card in the mobile timeline: one line per run, each opening
// that run in full; or a run folded in place to a line of its own.
import { useAtomValue } from "@effect/atom-react";
import {
  CHAT_SCHEDULE_CARD_ROWS,
  CHAT_SCHEDULE_RUN_COPY,
  type ChatScheduleCard,
  chatScheduleCardHasMore,
  chatScheduleRunCopy,
  chatScheduleRunTime,
  chatScheduleRunTitle,
} from "@t3tools/client-runtime/state/chat";
import type { ChatConversationSummary, ChatMessage } from "@t3tools/contracts";
import { useLocale, useMessages } from "gt-react-native";
import { View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { RowPressable } from "../../components/ui/RowPressable";
import { useNowMinuteMs } from "../../lib/clock";
import { chat } from "../../state/chat";
import { ChatBadge } from "./ChatBadge";
import { BotAuthor, BotAvatar } from "./chatBots";
import { ChatRowLayout } from "./chatMessageRow";
import { chatShortTime } from "./chatTime";

/** A run's line: the first line of its reply, whether its AI resolved it, and when it came. */
export function ScheduleRunLine(props: {
  readonly run: ChatMessage;
  readonly onPress: () => void;
}) {
  const m = useMessages();
  const locale = useLocale();
  const nowMs = useNowMinuteMs();
  const { run } = props;
  const title = chatScheduleRunTitle(run, m);
  const time = chatScheduleRunTime(run.createdAt, nowMs, chatShortTime, m, locale);
  const resolved = run.botResolved === undefined ? null : m(CHAT_SCHEDULE_RUN_COPY.resolved);
  return (
    <RowPressable
      accessibilityRole="button"
      accessibilityLabel={
        resolved === null ? `${title}, ${time}` : `${title}, ${resolved}, ${time}`
      }
      onPress={props.onPress}
      className="flex-row items-center gap-3 px-3 py-2"
    >
      <Text
        textRole="footnote"
        numberOfLines={1}
        className={
          resolved === null
            ? "min-w-0 flex-1 text-foreground"
            : "min-w-0 flex-1 text-foreground-muted"
        }
      >
        {title}
      </Text>
      {resolved === null ? null : <ChatBadge tone="muted" label={resolved} />}
      <Text textRole="caption" className="text-foreground-muted">
        {time}
      </Text>
    </RowPressable>
  );
}

/**
 * A run folded in place: its task, when it came and the first line of its reply. Opens the run in
 * full where it is, and folds it again from above it.
 */
export function ScheduleRunInlineLine(props: {
  readonly run: ChatMessage;
  readonly scheduleName: string;
  readonly expanded: boolean;
  readonly onToggle: () => void;
}) {
  const m = useMessages();
  const locale = useLocale();
  const nowMs = useNowMinuteMs();
  const { run } = props;
  const title = chatScheduleRunTitle(run, m);
  const time = chatScheduleRunTime(run.createdAt, nowMs, chatShortTime, m, locale);
  const resolved = run.botResolved === undefined ? null : m(CHAT_SCHEDULE_RUN_COPY.resolved);
  return (
    <ScheduleRunsBox>
      <RowPressable
        accessibilityRole="button"
        accessibilityState={{ expanded: props.expanded }}
        accessibilityLabel={[props.scheduleName, props.expanded ? null : title, resolved, time]
          .filter((part) => part !== null && part !== "")
          .join(", ")}
        onPress={props.onToggle}
        className="gap-0.5 px-3 py-2"
      >
        <View className="flex-row items-center gap-1.5">
          <SymbolView name="clock" size={12} tintColorClassName="accent-foreground-muted" />
          <Text
            textRole="label"
            numberOfLines={1}
            className="min-w-0 flex-1 font-t3-medium text-foreground"
          >
            {props.scheduleName}
          </Text>
          {resolved === null ? null : <ChatBadge tone="muted" label={resolved} />}
          <Text textRole="caption" className="text-foreground-muted">
            {time}
          </Text>
          <SymbolView
            name={props.expanded ? "chevron.up" : "chevron.down"}
            size={10}
            tintColorClassName="accent-foreground-muted"
          />
        </View>
        {props.expanded ? null : (
          <Text
            textRole="footnote"
            numberOfLines={1}
            className={resolved === null ? "text-foreground" : "text-foreground-muted"}
          >
            {title}
          </Text>
        )}
      </RowPressable>
    </ScheduleRunsBox>
  );
}

/** A run folded in place, under the AI that ran it. */
export function ScheduleRunFoldedRow(props: {
  readonly summary: ChatConversationSummary;
  readonly message: ChatMessage;
  readonly scheduleName: string;
  readonly onExpand: () => void;
}) {
  const group = useAtomValue(chat.groupAtom(props.summary.id));
  const { message } = props;
  const bot = group.bots.find((item) => item.id === message.authorId);
  const name = bot?.name ?? message.authorUsername ?? "AI";
  return (
    <View className="px-2 py-1">
      <ChatRowLayout
        startsRun
        at={message.createdAt}
        avatar={<BotAvatar botId={message.authorId} name={name} />}
        author={<BotAuthor summary={props.summary} bot={bot} fallbackName={name} />}
      >
        <View className="pt-1">
          <ScheduleRunInlineLine
            run={message}
            scheduleName={props.scheduleName}
            expanded={false}
            onToggle={props.onExpand}
          />
        </View>
      </ChatRowLayout>
    </View>
  );
}

/** The bordered, rounded list runs sit in, in the timeline and in the sheet. */
export function ScheduleRunsBox(props: { readonly children: React.ReactNode }) {
  return (
    <View className="overflow-hidden rounded-2xl border-continuous border border-border bg-grouped-card">
      {props.children}
    </View>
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
  /** A run's seq, or null for every run. */
  readonly onOpen: (seq: number | null) => void;
}) {
  const m = useMessages();
  const group = useAtomValue(chat.groupAtom(props.summary.id));
  const { message, card } = props;
  const bot = group.bots.find((item) => item.id === message.authorId);
  const name = bot?.name ?? message.authorUsername ?? "AI";
  return (
    <View className="px-2 py-1">
      <ChatRowLayout
        startsRun
        at={message.createdAt}
        avatar={<BotAvatar botId={message.authorId} name={name} />}
        author={<BotAuthor summary={props.summary} bot={bot} fallbackName={name} />}
      >
        <View className="pt-1">
          <ScheduleRunsBox>
            <View className="flex-row items-center gap-1.5 border-b border-border-subtle px-3 py-1.5">
              <SymbolView name="clock" size={12} tintColorClassName="accent-foreground-muted" />
              <Text
                textRole="label"
                numberOfLines={1}
                className="min-w-0 flex-1 font-t3-medium text-foreground"
              >
                {card.scheduleName}
              </Text>
              {card.answered ? null : (
                <Text textRole="caption" className="text-foreground-muted">
                  {chatScheduleRunCopy.runCount(card.runs.length, m)}
                </Text>
              )}
            </View>
            {card.runs.slice(0, CHAT_SCHEDULE_CARD_ROWS).map((run) => (
              <ScheduleRunLine key={run.seq} run={run} onPress={() => props.onOpen(run.seq)} />
            ))}
            {chatScheduleCardHasMore(card) ? (
              <RowPressable
                accessibilityRole="button"
                onPress={() => props.onOpen(null)}
                className="border-t border-border-subtle px-3 py-2"
              >
                <Text textRole="label" className="font-t3-medium text-primary-text">
                  {m(CHAT_SCHEDULE_RUN_COPY.seeAll)}
                </Text>
              </RowPressable>
            ) : null}
          </ScheduleRunsBox>
        </View>
      </ChatRowLayout>
    </View>
  );
}
