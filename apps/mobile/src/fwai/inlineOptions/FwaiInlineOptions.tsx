// fwai: a reply's ```options blocks as native buttons under each question. Picks go out as one
// ordinary user message through the composer's own send, with whatever the composer holds.
import { useAtomValue } from "@effect/atom-react";
import { parseScopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  answeredInlineQuestionCount,
  everyInlineQuestionHasRecommendation,
  inlineOptionsNativeMarkdown,
  inlineOptionsNativeQuestions,
  inlineOptionsQuestionForFence,
  inlineOptionsSendOnPick,
  inlineAnswersFromMessage,
  inlineOptionsStatus,
  NO_INLINE_OPTIONS_ANSWERS,
  parseInlineOptionsMessage,
  type InlineOptionsAnswers,
  type InlineOptionsQuestion,
} from "@t3tools/client-runtime/fwai/inline-options/inlineOptions";
import type { EnvironmentId, ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { createContext, use, type ReactElement, type ReactNode } from "react";
import { View } from "react-native";
import type { MarkdownCodeBlock } from "react-native-enriched-markdown";

import { Button } from "../../components/ui/Button";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { revealAboveKeyboard } from "./fwaiInlineOptionsFeed";
import { fwaiInlineOptionsStore, NO_TIMELINE, timelineAtom } from "./fwaiInlineOptionsState";
import { OptionsCard } from "./OptionsCard";
import { AgentMessageFace } from "../agentFigure/AgentMessageFace";

interface InlineOptionsScope {
  readonly threadRef: ScopedThreadRef;
  readonly messageId: string;
  readonly questions: ReadonlyArray<InlineOptionsQuestion>;
  /** Some of them can be sent alone. */
  readonly partly: boolean;
  /** Those that still take an answer. */
  readonly open: ReadonlyArray<InlineOptionsQuestion>;
  /** What the user message after the reply answered, once there is one. */
  readonly answered: InlineOptionsAnswers;
}

const NO_QUESTIONS: ReadonlyArray<InlineOptionsQuestion> = [];
const Scope = createContext<InlineOptionsScope | null>(null);

/** The reply whose fences are being drawn, if it asks anything. */
export function useScope() {
  return use(Scope);
}

/** Wraps an assistant reply so its ```options fences can render as buttons. */
export function InlineOptionsReply(props: {
  readonly environmentId: EnvironmentId;
  /** Set for assistant replies only; anything else keeps its fences as code. */
  readonly reply: { readonly threadId: ThreadId; readonly messageId: string } | undefined;
  readonly text: string;
  readonly children: ReactNode;
}) {
  const parsed = parseInlineOptionsMessage(props.text)?.questions ?? null;
  const threadKey =
    props.reply && parsed ? scopedThreadKey(props.environmentId, props.reply.threadId) : null;
  const threadRef = threadKey === null ? null : parseScopedThreadKey(threadKey);
  const timeline = useAtomValue(threadKey === null ? NO_TIMELINE : timelineAtom(threadKey));
  const messageId = props.reply?.messageId ?? "";
  const status = threadRef ? inlineOptionsStatus(timeline, messageId) : null;
  const answerable = status?.kind === "answerable";
  const answer = status?.kind === "readonly" ? status.answer : null;
  const settled = status?.kind === "answerable" ? status.settled : undefined;
  // Only cards are counted and sent; a block the view would leave as code is not a question here.
  const questions =
    parsed && answerable ? inlineOptionsNativeQuestions(props.text, parsed) : parsed;
  const scope =
    threadRef && questions && questions.length > 0
      ? {
          threadRef,
          messageId,
          questions,
          partly: status?.kind === "answerable" && status.partly === true,
          open: !answerable
            ? NO_QUESTIONS
            : settled === undefined
              ? questions
              : questions.filter(({ id }) => !settled.ids.has(id)),
          answered:
            settled?.answers ??
            (answer ? inlineAnswersFromMessage(questions, answer) : NO_INLINE_OPTIONS_ANSWERS),
        }
      : null;
  return (
    <Scope value={scope}>
      <AgentMessageFace threadId={props.reply?.threadId} />
      {props.children}
    </Scope>
  );
}

/** Only a reply row has a read-aloud id; reasoning and sent messages keep their fences as code. */
export function replyOf(props: {
  readonly environmentId: EnvironmentId;
  readonly citationSource?: { readonly threadId: ThreadId; readonly messageId: string } | undefined;
  readonly readAloudId?: string | undefined;
}) {
  return {
    environmentId: props.environmentId,
    reply: props.readAloudId === undefined ? undefined : props.citationSource,
  };
}

/** What the native view draws: the reply's ```options blocks out of list items, so they can be cards. */
export function nativeMarkdown(scope: InlineOptionsScope | null, markdown: string): string {
  return scope === null ? markdown : inlineOptionsNativeMarkdown(markdown, scope.questions);
}

/** The buttons for one finished ```options fence, or undefined to keep the native code block. */
export function codeBlock(
  scope: InlineOptionsScope | null,
  block: MarkdownCodeBlock,
): ReactElement | undefined {
  if (scope === null || block.language !== "options" || !block.isComplete) return undefined;
  const question = inlineOptionsQuestionForFence(scope.questions, block.code);
  return question ? <InlineOptionsQuestionBlock scope={scope} question={question} /> : undefined;
}

function InlineOptionsQuestionBlock({
  scope,
  question,
}: {
  scope: InlineOptionsScope;
  question: InlineOptionsQuestion;
}) {
  const { threadRef, messageId, open: questions } = scope;
  const open = questions.includes(question);
  const draft = useAtomValue(fwaiInlineOptionsStore.draftAtom(threadRef));
  const sender = useAtomValue(fwaiInlineOptionsStore.senderAtom(threadRef));
  const enabled = open && sender !== null && draft?.sending !== true;
  const answers = open ? fwaiInlineOptionsStore.answersFor(draft, messageId) : scope.answered;
  const sendOnPick = inlineOptionsSendOnPick(questions);
  const last = questions.at(-1)?.id === question.id;
  return (
    <OptionsCard
      question={question}
      answers={answers}
      answerable={open}
      enabled={enabled}
      onPick={(label) =>
        fwaiInlineOptionsStore.pick(threadRef, messageId, questions, question, label)
      }
      onToggleOther={() =>
        fwaiInlineOptionsStore.toggleOther(threadRef, messageId, questions, question)
      }
      onOtherText={(text) =>
        fwaiInlineOptionsStore.setOtherText(threadRef, messageId, questions, question, text)
      }
      reveal={(input) =>
        revealAboveKeyboard(scopedThreadKey(threadRef.environmentId, threadRef.threadId), input)
      }
    >
      {last && enabled && (!sendOnPick || question.id in answers.custom) ? (
        <InlineOptionsSendBar scope={scope} answers={answers} sendOnly={sendOnPick} />
      ) : null}
    </OptionsCard>
  );
}

function InlineOptionsSendBar({
  scope,
  answers,
  sendOnly,
}: {
  scope: InlineOptionsScope;
  answers: InlineOptionsAnswers;
  /** A lone single choice shows the bar only for its "Other" answer. */
  sendOnly: boolean;
}) {
  const gt = useGT();
  const total = scope.open.length;
  const answered = answeredInlineQuestionCount(scope.open, answers);
  return (
    <View className="flex-row flex-wrap justify-end gap-2">
      {!sendOnly && everyInlineQuestionHasRecommendation(scope.open) ? (
        <Button
          size="compact"
          tone="secondary"
          label={gt`Select all recommended`}
          onPress={() =>
            fwaiInlineOptionsStore.selectRecommended(scope.threadRef, scope.messageId, scope.open)
          }
        />
      ) : null}
      <Button
        size="compact"
        tone="primary"
        label={gt`Send (${{ answered }}/${{ total }})`}
        disabled={answered < (scope.partly ? 1 : total)}
        onPress={() => void fwaiInlineOptionsStore.send(scope.threadRef, scope.messageId)}
      />
    </View>
  );
}
