// fwai: a reply's ```options blocks as native buttons under each question. Picks go out as one
// ordinary user message through the composer's own send, with whatever the composer holds.
import { useAtomValue } from "@effect/atom-react";
import { parseScopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  answeredInlineQuestionCount,
  everyInlineQuestionHasRecommendation,
  inlineOptionsQuestionForFence,
  inlineOptionsSendOnPick,
  inlineOptionsStatus,
  inlineSelectionsFromMessage,
  parseInlineOptionsMessage,
  recommendedInlineSelections,
  type InlineOptionsQuestion,
  type InlineOptionsSelections,
} from "@t3tools/client-runtime/fwai/inline-options/inlineOptions";
import type { EnvironmentId, ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { createContext, use, type ReactElement, type ReactNode } from "react";
import { Pressable, View } from "react-native";
import type { MarkdownCodeBlock } from "react-native-enriched-markdown";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ListSection } from "../../components/ui/ListSection";
import { cn } from "../../lib/cn";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { fwaiInlineOptionsStore, NO_TIMELINE, timelineAtom } from "./fwaiInlineOptionsState";

interface InlineOptionsScope {
  readonly threadRef: ScopedThreadRef;
  readonly messageId: string;
  readonly questions: ReadonlyArray<InlineOptionsQuestion>;
  readonly answerable: boolean;
  /** What the user message after the reply picked, once there is one. */
  readonly answered: InlineOptionsSelections;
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
  const questions = parseInlineOptionsMessage(props.text)?.questions ?? null;
  const threadKey =
    props.reply && questions ? scopedThreadKey(props.environmentId, props.reply.threadId) : null;
  const threadRef = threadKey === null ? null : parseScopedThreadKey(threadKey);
  const timeline = useAtomValue(threadKey === null ? NO_TIMELINE : timelineAtom(threadKey));
  const messageId = props.reply?.messageId ?? "";
  const status = threadRef ? inlineOptionsStatus(timeline, messageId) : null;
  const answerable = status?.kind === "answerable";
  const answer = status?.kind === "readonly" ? status.answer : null;
  const scope =
    threadRef && questions
      ? {
          threadRef,
          messageId,
          questions,
          answerable,
          answered: answer ? inlineSelectionsFromMessage(questions, answer) : {},
        }
      : null;
  return <Scope value={scope}>{props.children}</Scope>;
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
  const selections = scope.answerable
    ? fwaiInlineOptionsStore.selectionsFor(draft, scope.messageId)
    : scope.answered;
  const picked = selections[question.id] ?? [];
  const sendOnPick = inlineOptionsSendOnPick(scope.questions);
  const last = scope.questions.at(-1)?.id === question.id;
  const recommended = gt({ context: "an option the agent suggests" })`Recommended`;

  const pick = (label: string) =>
    fwaiInlineOptionsStore.pick(scope.threadRef, scope.messageId, scope.questions, question, label);

  return (
    <View className="my-1 gap-2">
      <ListSection>
        {question.options.map((option, index) => {
          const checked = picked.includes(option.label);
          return (
            <View
              key={option.label}
              className={index > 0 ? "border-t border-border-subtle" : undefined}
            >
              <Pressable
                accessibilityRole={question.multiple ? "checkbox" : "radio"}
                accessibilityState={{ checked, disabled: !enabled }}
                // VoiceOver reads only the focused option, so each one names its question.
                accessibilityLabel={
                  option.recommended
                    ? `${question.label}, ${option.label}, ${recommended}`
                    : `${question.label}, ${option.label}`
                }
                disabled={!enabled}
                className={cn(
                  "min-h-12 flex-row items-center gap-3 px-4 py-2.5 active:bg-subtle",
                  !enabled && !checked && "opacity-45",
                )}
                onPress={() => pick(option.label)}
              >
                <View className="min-w-0 flex-1 flex-row flex-wrap items-center gap-2">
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
                <View
                  accessibilityElementsHidden
                  importantForAccessibility="no-hide-descendants"
                  className="size-6 items-center justify-center"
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
      </ListSection>
      {last && !sendOnPick && enabled ? (
        <InlineOptionsSendBar scope={scope} selections={selections} />
      ) : null}
    </View>
  );
}

function InlineOptionsSendBar({
  scope,
  selections,
}: {
  scope: InlineOptionsScope;
  selections: InlineOptionsSelections;
}) {
  const gt = useGT();
  const total = scope.questions.length;
  const answered = answeredInlineQuestionCount(scope.questions, selections);
  return (
    <View className="flex-row flex-wrap justify-end gap-2">
      {everyInlineQuestionHasRecommendation(scope.questions) ? (
        <Button
          size="compact"
          tone="secondary"
          label={gt`Select all recommended`}
          onPress={() =>
            fwaiInlineOptionsStore.setSelections(
              scope.threadRef,
              scope.messageId,
              scope.questions,
              recommendedInlineSelections(scope.questions),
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
