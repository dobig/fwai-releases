import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  buildPendingUserInputAnswers,
  isPendingUserInputOptionSelected,
  setPendingUserInputCustomAnswer,
  togglePendingUserInputOptionSelection,
  type PendingUserInputDraftAnswer,
} from "@t3tools/client-runtime/state/pending-user-input";
import type { PersonalAgentChildQuestion } from "@t3tools/client-runtime/state/personal-agent";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  seedUserInputDraftAnswers,
  type ThreadUserInputQuestion,
} from "@t3tools/client-runtime/state/thread-requests";
import {
  AuthOrchestrationOperateScope,
  type ProviderUserInputAnswers,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { markdownProseDirection } from "@t3tools/shared/textDirection";
import { T, useGT, useMessages, Var } from "gt-react-native";
import {
  useContext,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  type ComponentProps,
  type Ref,
} from "react";
import { Pressable, ScrollView, View, type TextInputInstance } from "react-native";
import Animated from "react-native-reanimated";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ListSection } from "../../components/ui/ListSection";
import { cn } from "../../lib/cn";
import { SelectableMarkdownText } from "../../native/SelectableMarkdownText";
import { useOpenPullRequest } from "../../native/useOpenPullRequest";
import { AskAnswerContext, useWithoutTaskAsks } from "../../fwai/botJobs/taskAsksState";
import { personalAgentChildQuestionsAtom } from "../../state/personalAgent";
import { useEnvironmentScope } from "../../state/session";
import { useThreadCapabilities } from "../../state/sharing";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useMarkdownPreviewStyles } from "../files/FileMarkdownPreview";

function QuestionMarkdown({ markdown }: { readonly markdown: string }) {
  const styles = useMarkdownPreviewStyles();
  const openLink = useOpenPullRequest();
  return (
    <SelectableMarkdownText
      markdown={markdown}
      textStyle={styles.nativeTextStyle}
      writingDirection={markdownProseDirection(markdown)}
      onLinkPress={(href) => void openLink(href)}
      preserveSoftBreaks
    />
  );
}

function CustomAnswerInput({
  ref,
  ...props
}: {
  readonly ref: Ref<TextInputInstance>;
  readonly question: ThreadUserInputQuestion;
  readonly initialText: string;
  readonly disabled: boolean;
  readonly onChangeText: (text: string) => void;
  readonly onInputFocusChange: (focused: boolean) => void;
}) {
  const gt = useGT();
  const [initialText] = useState(props.initialText);
  const focused = useRef(false);
  const onInputFocusChange = props.onInputFocusChange;
  // Unmounted inputs never emit onBlur; explicitly release keyboard ownership.
  const releaseFocus = useEffectEvent(() => {
    if (focused.current) onInputFocusChange(false);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- releases keyboard ownership on unmount, since an unmounted native input never emits blur
  useEffect(() => () => releaseFocus(), []);
  // Uncontrolled, as in the thread's own question card, so iOS keeps its autocorrection.
  return (
    <TextInput
      ref={ref}
      defaultValue={initialText}
      multiline={props.question.initialAnswer !== undefined}
      editable={!props.disabled}
      onChangeText={props.onChangeText}
      onFocus={() => {
        focused.current = true;
        onInputFocusChange(true);
      }}
      onBlur={() => {
        focused.current = false;
        onInputFocusChange(false);
      }}
      placeholder={gt`Type your answer`}
      className="min-h-[48px] rounded-2xl border border-input-border bg-input px-3.5 py-3 font-sans text-base text-foreground"
    />
  );
}

export function ChildQuestion({
  entry,
  onInputFocusChange,
}: {
  entry: PersonalAgentChildQuestion;
  onInputFocusChange: (focused: boolean) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const { thread, userInput } = entry;
  const canOperate = useEnvironmentScope(thread.environmentId, AuthOrchestrationOperateScope);
  const capabilities = useThreadCapabilities(thread.environmentId, thread.threadId);
  const canAnswer = canOperate && capabilities.sendMessages && capabilities.answerQuestions;
  const respond = useAtomCommand(threadEnvironment.respondToUserInput, { reportFailure: false });
  const dismiss = useAtomCommand(threadEnvironment.dismissUserInput, { reportFailure: false });
  const [drafts, setDrafts] = useState<Record<string, PendingUserInputDraftAnswer>>(() =>
    seedUserInputDraftAnswers(userInput.questions, {}),
  );
  const onAnswer = useContext(AskAnswerContext);
  const [responding, setResponding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputs = useRef(new Map<string, TextInputInstance>());
  const answers = buildPendingUserInputAnswers(userInput.questions, drafts);
  const disabled = !canAnswer || responding || userInput.responseCapability === "not_resumable";

  const run = async (
    send: () => Promise<AtomCommandResult<unknown, unknown>>,
    fallback: string,
  ) => {
    if (disabled) return;
    setResponding(true);
    setError(null);
    const result = await send();
    if (!isAtomCommandInterrupted(result)) onAnswer?.(result._tag === "Success");
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setError(errorDisplayMessage(failure, messages) ?? fallback);
    }
    setResponding(false);
  };
  const selectOption = (question: ThreadUserInputQuestion, optionValue: string) => {
    if (disabled) return;
    if (drafts[question.id]?.customAnswer) inputs.current.get(question.id)?.clear();
    setDrafts((existing) => ({
      ...existing,
      [question.id]: togglePendingUserInputOptionSelection(
        question,
        existing[question.id],
        optionValue,
      ),
    }));
  };

  return (
    <View className="gap-2">
      <Text className="font-t3-bold text-sm text-foreground">
        <T>
          Question from <Var>{entry.title}</Var>
        </T>
      </Text>
      <View className="gap-2.5 rounded-[20px] border border-border bg-card-alt p-4">
        {userInput.questions.map((question) => {
          const draft = drafts[question.id];
          return (
            <View key={question.id} className="gap-2">
              <QuestionMarkdown markdown={question.question} />
              {question.header.trim() && question.header.trim() !== question.question.trim() ? (
                <Text textRole="footnote" className="font-t3-medium text-foreground-secondary">
                  {question.header}
                </Text>
              ) : null}
              {question.multiSelect ? (
                <Text textRole="footnote" className="text-foreground-secondary">
                  <T>Select all that apply</T>
                </Text>
              ) : null}
              {question.options.length > 0 ? (
                <ListSection>
                  {question.options.map((option, index) => {
                    const optionValue = option.value ?? option.label.trim();
                    const selected = isPendingUserInputOptionSelected(question, draft, optionValue);
                    return (
                      <View
                        key={optionValue}
                        className={index > 0 ? "border-t border-border-subtle" : undefined}
                      >
                        <Pressable
                          accessibilityRole={question.multiSelect ? "checkbox" : "radio"}
                          accessibilityState={{ checked: selected, disabled }}
                          disabled={disabled}
                          className={cn(
                            "min-h-12 flex-row items-center gap-3 px-4 py-2.5 active:bg-subtle",
                            disabled && "opacity-45",
                          )}
                          onPress={() => selectOption(question, optionValue)}
                        >
                          <View className="min-w-0 flex-1 gap-0.5">
                            <Text textRole="body">{option.label}</Text>
                            {option.description && option.description !== option.label ? (
                              <Text textRole="footnote" className="text-foreground-secondary">
                                {option.description}
                              </Text>
                            ) : null}
                          </View>
                          <View className="size-6 items-center justify-center">
                            {selected ? (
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
                        {option.preview ? (
                          <View className="px-4 pb-3">
                            <QuestionMarkdown markdown={option.preview} />
                          </View>
                        ) : null}
                      </View>
                    );
                  })}
                </ListSection>
              ) : null}
              {question.allowCustomAnswer !== false ? (
                <CustomAnswerInput
                  question={question}
                  initialText={draft?.customAnswer ?? ""}
                  disabled={disabled}
                  onInputFocusChange={onInputFocusChange}
                  ref={(input) => {
                    if (input) inputs.current.set(question.id, input);
                    else inputs.current.delete(question.id);
                  }}
                  onChangeText={(text) =>
                    setDrafts((existing) => ({
                      ...existing,
                      [question.id]: setPendingUserInputCustomAnswer(
                        question,
                        existing[question.id],
                        text,
                      ),
                    }))
                  }
                />
              ) : null}
            </View>
          );
        })}
        <Button
          label={responding ? gt`Submitting...` : gt`Submit answers`}
          fullWidth
          tone={answers ? "primary" : "secondary"}
          disabled={disabled || answers === null}
          onPress={() => {
            if (answers === null) return;
            void run(
              () =>
                respond({
                  environmentId: thread.environmentId,
                  input: {
                    threadId: thread.threadId,
                    requestId: userInput.requestId,
                    answers: answers as ProviderUserInputAnswers,
                  },
                }),
              gt`Failed to submit user input.`,
            );
          }}
        />
        {userInput.dismissible ? (
          <Button
            label={gt`Dismiss without answering`}
            tone="text"
            disabled={disabled}
            onPress={() =>
              void run(
                () =>
                  dismiss({
                    environmentId: thread.environmentId,
                    input: { threadId: thread.threadId, requestId: userInput.requestId },
                  }),
                gt`Failed to dismiss the question.`,
              )
            }
          />
        ) : null}
        {error !== null ? (
          <Text
            accessibilityRole="alert"
            accessibilityLiveRegion="polite"
            className="font-sans text-sm text-danger-foreground"
          >
            {error}
          </Text>
        ) : null}
      </View>
    </View>
  );
}

export type ChildThreadQuestionsHeightStyle = ComponentProps<typeof Animated.View>["style"];

/** Above the personal agent's composer: what its tasks ask the user. */
export function ChildThreadQuestions({
  threadRef,
  heightStyle,
  onInputFocusChange,
}: {
  readonly threadRef: ScopedThreadRef;
  /** The room between the header and the composer, which follows the keyboard. */
  readonly heightStyle: ChildThreadQuestionsHeightStyle;
  readonly onInputFocusChange: (focused: boolean) => void;
}) {
  const questions = useWithoutTaskAsks(
    threadRef,
    useAtomValue(personalAgentChildQuestionsAtom(threadRef)),
  );
  if (questions.length === 0) return null;
  return (
    <Animated.View style={heightStyle} className="shrink-0 overflow-hidden">
      <ScrollView
        style={{ flexShrink: 1 }}
        contentContainerClassName="gap-3 px-4 pb-3"
        keyboardShouldPersistTaps="handled"
        nestedScrollEnabled
      >
        {questions.map((entry) => (
          <ChildQuestion
            key={JSON.stringify([
              entry.thread.environmentId,
              entry.thread.threadId,
              entry.userInput.requestId,
            ])}
            entry={entry}
            onInputFocusChange={onInputFocusChange}
          />
        ))}
      </ScrollView>
    </Animated.View>
  );
}
