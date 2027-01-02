// fwai: what a task further down waits on the user for, in the threads above it and in its job's
// details. It is the asking thread's own card, answered there; when it is settled anywhere it is
// gone here too.
import { useAtomValue } from "@effect/atom-react";
import {
  askFrom,
  ASK_LATE_CLOSE,
  askLateText,
  asksInView,
  askTask,
} from "@t3tools/client-runtime/fwai/bot-jobs/jobAsks";
import type { EnvironmentId, FwaiJobAsk, FwaiJobId, ScopedThreadRef } from "@t3tools/contracts";
import { useMessages } from "gt-react-native";
import { type ReactNode, useState } from "react";
import { Pressable, ScrollView, View } from "react-native";
import Animated from "react-native-reanimated";

import { AppText as Text } from "../../components/ui/AppText";
import {
  ChildQuestion,
  type ChildThreadQuestionsHeightStyle,
} from "../../features/personalAgent/ChildThreadQuestions";
import { ChildApproval } from "../../features/threads/ChildThreadApprovals";
import { SecretRequestCard } from "../../features/threads/SecretRequestCard";
import { useUniwindTheme } from "../../lib/useUniwindTheme";
import { environmentThreadDetails } from "../../state/threads";
import { FwaiConfirmCardItem } from "../confirmCards/FwaiConfirmCards";
import { AskAnswerContext, jobAsks } from "./taskAsksState";

const NO_FOCUS = () => undefined;

/** The user has just answered, but not in time. */
function Late(props: {
  readonly ask: FwaiJobAsk;
  readonly ended: NonNullable<FwaiJobAsk["ended"]>;
  readonly onClose: () => void;
}) {
  const m = useMessages();
  return (
    <View className="flex-row items-center gap-2 px-1">
      <Text
        accessibilityLiveRegion="polite"
        className="min-w-0 flex-1 font-sans text-sm text-foreground-muted"
      >
        {askLateText(props.ask, props.ended, m)}
      </Text>
      <Pressable
        accessibilityRole="button"
        onPress={props.onClose}
        className="min-h-11 justify-center px-2 active:opacity-70"
      >
        <Text className="font-t3-medium text-sm text-primary">{m(ASK_LATE_CLOSE)}</Text>
      </Pressable>
    </View>
  );
}

/** A permission or question, whose content its own thread has. */
function RequestAsk({
  thread,
  ask,
  onInputFocusChange,
}: {
  readonly thread: ScopedThreadRef;
  readonly ask: FwaiJobAsk;
  readonly onInputFocusChange: (focused: boolean) => void;
}) {
  const pending = useAtomValue(environmentThreadDetails.pendingRequestsAtom(thread));
  const { title } = ask;
  if (ask.what.kind === "question") {
    const userInput = pending?.userInputs.find(({ requestId }) => requestId === ask.id);
    return userInput === undefined ? null : (
      <ChildQuestion entry={{ thread, title, userInput }} onInputFocusChange={onInputFocusChange} />
    );
  }
  const approval = pending?.approvals.find(({ requestId }) => requestId === ask.id);
  return approval === undefined ? null : <ChildApproval entry={{ thread, title, approval }} />;
}

function TaskAsk({
  environmentId,
  ask,
  onAnswered,
  onInputFocusChange = NO_FOCUS,
}: {
  readonly environmentId: EnvironmentId;
  readonly ask: FwaiJobAsk;
  readonly onAnswered: (id: string, taken: boolean) => void;
  readonly onInputFocusChange?: ((focused: boolean) => void) | undefined;
}) {
  const m = useMessages();
  const iconColor = useUniwindTheme()["--color-icon-subtle"];
  if (ask.ended !== undefined) {
    return <Late ask={ask} ended={ask.ended} onClose={() => onAnswered(ask.id, true)} />;
  }
  const { what } = ask;
  const task = askTask(ask, m);
  let card: ReactNode = null;
  if (what.kind === "secret") {
    const { item } = what;
    card = (
      <SecretRequestCard
        environmentId={environmentId}
        projectedItem={{
          item,
          visibility: "local",
          position: 0,
          sourceThreadId: item.threadId,
          sourceItemId: item.id,
        }}
        iconColor={iconColor}
      />
    );
  } else if (what.kind === "confirm") {
    card = (
      <FwaiConfirmCardItem environmentId={environmentId} card={what.card} title={askFrom(ask, m)} />
    );
  } else {
    card = (
      <RequestAsk
        thread={{ environmentId, threadId: ask.threadId }}
        ask={ask}
        onInputFocusChange={onInputFocusChange}
      />
    );
  }
  return (
    <View className="gap-1.5">
      {what.kind === "secret" ? (
        <Text className="font-t3-bold text-sm text-foreground">{askFrom(ask, m)}</Text>
      ) : null}
      {task === null ? null : (
        <Text className="font-sans text-sm text-foreground-muted">{task}</Text>
      )}
      <AskAnswerContext value={(taken) => onAnswered(ask.id, taken)}>{card}</AskAnswerContext>
    </View>
  );
}

/** What of `asks` is there to see, and how each says whether an answer sent from here was taken. */
function useAsksInView<Placed>(asks: ReadonlyArray<Placed>, askOf: (placed: Placed) => FwaiJobAsk) {
  // Answers sent from here that were refused: another came first.
  const [refused, setRefused] = useState<ReadonlySet<string>>(() => new Set());
  const onAnswered = (id: string, taken: boolean) =>
    setRefused((known) =>
      taken === !known.has(id)
        ? known
        : new Set(taken ? [...known].filter((one) => one !== id) : [...known, id]),
    );
  return { shown: asksInView(asks, askOf, refused), onAnswered };
}

const keyOf = ({ id, threadId }: FwaiJobAsk, environmentId: EnvironmentId) =>
  JSON.stringify([environmentId, threadId, id]);

/** Above a thread's composer: what the tasks below it, however deep, wait on the user for. */
export function TaskAsks({
  threadRef,
  heightStyle,
  onInputFocusChange,
}: {
  readonly threadRef: ScopedThreadRef;
  /** The room between the header and the composer, which follows the keyboard. */
  readonly heightStyle: ChildThreadQuestionsHeightStyle;
  readonly onInputFocusChange: (focused: boolean) => void;
}) {
  const { shown, onAnswered } = useAsksInView(
    useAtomValue(jobAsks.placedAtom(threadRef)),
    ({ ask }) => ask,
  );
  if (shown.length === 0) return null;
  return (
    <Animated.View style={heightStyle} className="shrink-0 overflow-hidden">
      <ScrollView
        style={{ flexShrink: 1 }}
        // The conversation scrolls behind it.
        className="bg-thread-canvas"
        contentContainerClassName="gap-3 px-4 pb-3 pt-1"
        keyboardShouldPersistTaps="handled"
        nestedScrollEnabled
      >
        {shown.map(({ environmentId, ask }) => (
          <TaskAsk
            key={keyOf(ask, environmentId)}
            environmentId={environmentId}
            ask={ask}
            onAnswered={onAnswered}
            onInputFocusChange={onInputFocusChange}
          />
        ))}
      </ScrollView>
    </Animated.View>
  );
}

/** The same in the details of the job they hold up. */
export function JobTaskAsks({
  environmentId,
  job,
}: {
  readonly environmentId: EnvironmentId;
  readonly job: FwaiJobId;
}) {
  const { shown, onAnswered } = useAsksInView(
    useAtomValue(jobAsks.ofJobAtom(environmentId, job)),
    (ask) => ask,
  );
  return shown.map((ask) => (
    <TaskAsk
      key={keyOf(ask, environmentId)}
      environmentId={environmentId}
      ask={ask}
      onAnswered={onAnswered}
    />
  ));
}
