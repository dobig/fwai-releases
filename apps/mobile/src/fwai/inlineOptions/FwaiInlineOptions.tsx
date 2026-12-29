// fwai: a reply's ```options blocks as native buttons under each question. Picks go out as one
// ordinary user message through the composer's own send, with whatever the composer holds.
import { useAtomValue } from "@effect/atom-react";
import { parseScopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  answeredInlineQuestionCount,
  everyInlineQuestionHasRecommendation,
  inlineOptionsHasQuestion,
  inlineOptionsHeading,
  inlineOptionsNativeMarkdown,
  inlineOptionsNativeQuestions,
  inlineOptionsQuestionForFence,
  inlineOptionsQuestionLine,
  inlineOptionsSendOnPick,
  inlineAnswersFromMessage,
  inlineOptionsStatus,
  inlineOtherAnswer,
  NO_INLINE_OPTIONS_ANSWERS,
  parseInlineOptionsMessage,
  type InlineOptionsAnswers,
  type InlineOptionsQuestion,
} from "@t3tools/client-runtime/fwai/inline-options/inlineOptions";
import type { EnvironmentId, ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { createContext, use, useRef, useState, type ReactElement, type ReactNode } from "react";
import { Pressable, TextInput, View, type TextInputInstance } from "react-native";
import type { MarkdownCodeBlock } from "react-native-enriched-markdown";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ListSection } from "../../components/ui/ListSection";
import { cn } from "../../lib/cn";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { revealAboveKeyboard } from "./fwaiInlineOptionsFeed";
import { fwaiInlineOptionsStore, NO_TIMELINE, timelineAtom } from "./fwaiInlineOptionsState";
import { AgentMessageFace } from "../agentFigure/AgentMessageFace";

interface InlineOptionsScope {
  readonly threadRef: ScopedThreadRef;
  readonly messageId: string;
  readonly questions: ReadonlyArray<InlineOptionsQuestion>;
  readonly answerable: boolean;
  /** What the user message after the reply answered, once there is one. */
  readonly answered: InlineOptionsAnswers;
}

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
  // Only cards are counted and sent; a block the view would leave as code is not a question here.
  const questions =
    parsed && answerable ? inlineOptionsNativeQuestions(props.text, parsed) : parsed;
  const scope =
    threadRef && questions && questions.length > 0
      ? {
          threadRef,
          messageId,
          questions,
          answerable,
          answered: answer
            ? inlineAnswersFromMessage(questions, answer)
            : NO_INLINE_OPTIONS_ANSWERS,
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
  const gt = useGT();
  const draft = useAtomValue(fwaiInlineOptionsStore.draftAtom(scope.threadRef));
  const sender = useAtomValue(fwaiInlineOptionsStore.senderAtom(scope.threadRef));
  const enabled = scope.answerable && sender !== null && draft?.sending !== true;
  const answers = scope.answerable
    ? fwaiInlineOptionsStore.answersFor(draft, scope.messageId)
    : scope.answered;
  const picked = answers.selections[question.id] ?? [];
  const otherOpen = question.id in answers.custom;
  // An open, empty "Other" is not an answer yet, so a pick it has not replaced stays the only mark.
  const otherChecked =
    inlineOtherAnswer(answers, question.id) !== null || (otherOpen && picked.length === 0);
  const sendOnPick = inlineOptionsSendOnPick(scope.questions);
  const last = scope.questions.at(-1)?.id === question.id;
  const recommended = gt({ context: "an option the agent suggests" })`Recommended`;
  const otherLabel = gt({ context: "a choice that lets the user type their own answer" })`Other`;
  // Focus only after a tap, not when the feed mounts the row again.
  const focusOther = useRef(false);
  const claimFocus = () => {
    const tapped = focusOther.current;
    focusOther.current = false;
    return tapped;
  };

  const pick = (label: string) =>
    fwaiInlineOptionsStore.pick(scope.threadRef, scope.messageId, scope.questions, question, label);
  const asks = inlineOptionsHasQuestion(question);
  const heading = inlineOptionsHeading(question);
  // A question without a short label would be read again before every option.
  const optionPrefix =
    question.label === inlineOptionsQuestionLine(question) ? "" : `${question.label}, `;

  return (
    <View className="my-1 gap-2">
      <ListSection title={asks ? undefined : question.label}>
        {asks ? (
          <View accessible accessibilityRole="header" className="gap-1 px-4 pt-3 pb-2.5">
            <Text textRole="body" className="font-t3-semibold text-foreground">
              {heading}
            </Text>
            {question.detail !== undefined ? (
              <Text textRole="footnote" className="text-foreground-muted">
                {question.detail}
              </Text>
            ) : null}
          </View>
        ) : null}
        {question.options.map((option, index) => {
          const checked = picked.includes(option.label);
          return (
            <View
              key={option.label}
              className={index > 0 || asks ? "border-t border-border-subtle" : undefined}
            >
              <Pressable
                accessibilityRole={question.multiple ? "checkbox" : "radio"}
                accessibilityState={{ checked, disabled: !enabled }}
                // VoiceOver reads only the focused option, so each one names its question.
                accessibilityLabel={
                  option.recommended
                    ? `${optionPrefix}${option.label}, ${recommended}`
                    : `${optionPrefix}${option.label}`
                }
                accessibilityHint={option.description}
                disabled={!enabled}
                className={cn(
                  "min-h-12 flex-row items-center gap-3 px-4 py-2.5 active:bg-subtle",
                  !enabled && !checked && "opacity-45",
                )}
                onPress={() => pick(option.label)}
              >
                <View className="min-w-0 flex-1 gap-0.5">
                  <View className="flex-row flex-wrap items-center gap-2">
                    <Text textRole="body" className="shrink">
                      {option.label}
                    </Text>
                    {option.recommended ? (
                      <View className="rounded-md bg-secondary px-1.5 py-0.5">
                        <Text textRole="caption" className="text-secondary-foreground">
                          {recommended}
                        </Text>
                      </View>
                    ) : null}
                  </View>
                  {option.description !== undefined ? (
                    <Text textRole="footnote" className="text-foreground-muted">
                      {option.description}
                    </Text>
                  ) : null}
                </View>
                <View
                  accessibilityElementsHidden
                  importantForAccessibility="no-hide-descendants"
                  className="size-6 shrink-0 items-center justify-center"
                >
                  {checked ? (
                    <SymbolView
                      name="checkmark"
                      size={18}
                      tintColorClassName="accent-primary-text"
                      type="monochrome"
                      weight="semibold"
                    />
                  ) : null}
                </View>
              </Pressable>
            </View>
          );
        })}
        <View className="border-t border-border-subtle">
          <Pressable
            accessibilityRole={question.multiple ? "checkbox" : "radio"}
            accessibilityState={{
              checked: otherChecked,
              disabled: !enabled,
              ...(scope.answerable ? { expanded: otherOpen } : {}),
            }}
            accessibilityLabel={`${optionPrefix}${otherLabel}`}
            disabled={!enabled}
            className={cn(
              "min-h-12 flex-row items-center gap-3 px-4 py-2.5 active:bg-subtle",
              !enabled && !otherChecked && "opacity-45",
            )}
            onPress={() => {
              focusOther.current = !otherOpen;
              fwaiInlineOptionsStore.toggleOther(
                scope.threadRef,
                scope.messageId,
                scope.questions,
                question,
              );
            }}
          >
            <Text textRole="body" className="min-w-0 flex-1">
              {otherLabel}
            </Text>
            <View
              accessibilityElementsHidden
              importantForAccessibility="no-hide-descendants"
              className="size-6 shrink-0 items-center justify-center"
            >
              {otherChecked ? (
                <SymbolView
                  name="checkmark"
                  size={18}
                  tintColorClassName="accent-primary-text"
                  type="monochrome"
                  weight="semibold"
                />
              ) : null}
            </View>
          </Pressable>
          {otherOpen && scope.answerable ? (
            <OtherInput
              scope={scope}
              question={question}
              label={`${optionPrefix}${otherLabel}`}
              initialText={answers.custom[question.id] ?? ""}
              editable={enabled}
              claimFocus={claimFocus}
            />
          ) : null}
          {otherOpen && !scope.answerable ? (
            <View className="px-4 pb-3">
              <Text textRole="body" className="text-foreground">
                {inlineOtherAnswer(answers, question.id)}
              </Text>
            </View>
          ) : null}
        </View>
      </ListSection>
      {last && enabled && (!sendOnPick || otherOpen) ? (
        <InlineOptionsSendBar scope={scope} answers={answers} sendOnly={sendOnPick} />
      ) : null}
    </View>
  );
}

/**
 * The text box under an open "Other". Its starting text is taken once: the store's copy changes on
 * every keystroke, and feeding it back would reset an IME composition such as pinyin.
 */
function OtherInput(props: {
  scope: InlineOptionsScope;
  question: InlineOptionsQuestion;
  label: string;
  initialText: string;
  editable: boolean;
  /** True once after a tap on "Other", so a row the feed mounts again does not take focus. */
  claimFocus: () => boolean;
}) {
  const gt = useGT();
  const { scope, question } = props;
  const [initialText] = useState(props.initialText);
  const input = useRef<TextInputInstance | null>(null);
  const stopRevealing = useRef<(() => void) | null>(null);
  const threadKey = scopedThreadKey(scope.threadRef.environmentId, scope.threadRef.threadId);
  const reveal = () => {
    stopRevealing.current?.();
    stopRevealing.current = revealAboveKeyboard(threadKey, input.current);
  };
  return (
    <View className="px-4 pb-3">
      <TextInput
        accessibilityLabel={props.label}
        placeholder={gt`Your answer`}
        ref={(node) => {
          input.current = node;
          if (node !== null && props.claimFocus()) node.focus();
        }}
        onFocus={reveal}
        onBlur={() => {
          stopRevealing.current?.();
          stopRevealing.current = null;
        }}
        // A wrapped line grows the input down, under the keyboard again.
        onContentSizeChange={() => {
          if (stopRevealing.current !== null) reveal();
        }}
        defaultValue={initialText}
        multiline
        editable={props.editable}
        textAlignVertical="top"
        className="max-h-32 min-h-10 rounded-xl bg-subtle px-3 py-2.5 font-sans text-base text-foreground"
        onChangeText={(text) =>
          fwaiInlineOptionsStore.setOtherText(
            scope.threadRef,
            scope.messageId,
            scope.questions,
            question,
            text,
          )
        }
      />
    </View>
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
  const total = scope.questions.length;
  const answered = answeredInlineQuestionCount(scope.questions, answers);
  return (
    <View className="flex-row flex-wrap justify-end gap-2">
      {!sendOnly && everyInlineQuestionHasRecommendation(scope.questions) ? (
        <Button
          size="compact"
          tone="secondary"
          label={gt`Select all recommended`}
          onPress={() =>
            fwaiInlineOptionsStore.selectRecommended(
              scope.threadRef,
              scope.messageId,
              scope.questions,
            )
          }
        />
      ) : null}
      <Button
        size="compact"
        tone="primary"
        label={gt`Send (${{ answered }}/${{ total }})`}
        disabled={answered < total}
        onPress={() => void fwaiInlineOptionsStore.send(scope.threadRef, scope.messageId)}
      />
    </View>
  );
}
