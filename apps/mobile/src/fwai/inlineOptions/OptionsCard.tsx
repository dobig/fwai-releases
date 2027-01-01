// fwai: one question's options as native buttons, with "Other" for the user's own words. A reply's
// ```options blocks and the open questions of fwai Bot's jobs look the same because both use it.
import {
  inlineOptionsHasQuestion,
  inlineOptionsHeading,
  inlineOptionsQuestionLine,
  inlineOtherAnswer,
  type InlineOptionsAnswers,
  type InlineOptionsQuestion,
} from "@t3tools/client-runtime/fwai/inline-options/inlineOptions";
import { useGT } from "gt-react-native";
import { useRef, useState, type ReactNode } from "react";
import { Pressable, TextInput, View, type TextInputInstance } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { ListSection } from "../../components/ui/ListSection";
import { cn } from "../../lib/cn";

/** Keeps an input in view above the keyboard until the returned function is called. */
export type RevealInput = (input: TextInputInstance | null) => () => void;

export function OptionsCard(props: {
  readonly question: InlineOptionsQuestion;
  /** Shown over the card in place of the question's own label. */
  readonly title?: string;
  readonly answers: InlineOptionsAnswers;
  /** Still takes an answer; otherwise it shows the one given. */
  readonly answerable: boolean;
  readonly enabled: boolean;
  readonly onPick: (label: string) => void;
  readonly onToggleOther: () => void;
  readonly onOtherText: (text: string) => void;
  readonly reveal?: RevealInput;
  /** Below the card, such as its Send button. */
  readonly children?: ReactNode;
}) {
  const { question, title, answers, answerable, enabled } = props;
  const gt = useGT();
  const picked = answers.selections[question.id] ?? [];
  const otherOpen = question.id in answers.custom;
  /** Nothing to pick: the user can only write. */
  const wordsOnly = question.options.length === 0;
  // An open, empty "Other" is not an answer yet, so a pick it has not replaced stays the only mark.
  const otherChecked =
    inlineOtherAnswer(answers, question.id) !== null || (otherOpen && picked.length === 0);
  const recommended = gt({ context: "an option the agent suggests" })`Recommended`;
  const otherLabel = gt({ context: "a choice that lets the user type their own answer" })`Other`;
  // Focus only after a tap, not when the feed mounts the row again.
  const focusOther = useRef(false);
  const claimFocus = () => {
    const tapped = focusOther.current;
    focusOther.current = false;
    return tapped;
  };

  const asks = title === undefined && inlineOptionsHasQuestion(question);
  const heading = inlineOptionsHeading(question);
  // A question without a short label would be read again before every option.
  const optionPrefix =
    question.label === inlineOptionsQuestionLine(question) ? "" : `${question.label}, `;

  return (
    <View className="my-1 gap-2">
      <ListSection title={asks ? undefined : (title ?? question.label)}>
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
                onPress={() => props.onPick(option.label)}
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
        <View className={wordsOnly && !asks ? "pt-3" : "border-t border-border-subtle"}>
          {wordsOnly ? null : (
            <Pressable
              accessibilityRole={question.multiple ? "checkbox" : "radio"}
              accessibilityState={{
                checked: otherChecked,
                disabled: !enabled,
                ...(answerable ? { expanded: otherOpen } : {}),
              }}
              accessibilityLabel={`${optionPrefix}${otherLabel}`}
              disabled={!enabled}
              className={cn(
                "min-h-12 flex-row items-center gap-3 px-4 py-2.5 active:bg-subtle",
                !enabled && !otherChecked && "opacity-45",
              )}
              onPress={() => {
                focusOther.current = !otherOpen;
                props.onToggleOther();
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
          )}
          {(otherOpen || wordsOnly) && answerable ? (
            <OtherInput
              label={`${optionPrefix}${otherLabel}`}
              initialText={answers.custom[question.id] ?? ""}
              editable={enabled}
              claimFocus={claimFocus}
              onChangeText={props.onOtherText}
              reveal={props.reveal}
            />
          ) : null}
          {otherOpen && !answerable ? (
            <View className="px-4 pb-3">
              <Text textRole="body" className="text-foreground">
                {inlineOtherAnswer(answers, question.id)}
              </Text>
            </View>
          ) : null}
        </View>
      </ListSection>
      {props.children}
    </View>
  );
}

/**
 * The text box under an open "Other". Its starting text is taken once: the store's copy changes on
 * every keystroke, and feeding it back would reset an IME composition such as pinyin.
 */
function OtherInput(props: {
  label: string;
  initialText: string;
  editable: boolean;
  /** True once after a tap on "Other", so a row the feed mounts again does not take focus. */
  claimFocus: () => boolean;
  onChangeText: (text: string) => void;
  reveal: RevealInput | undefined;
}) {
  const gt = useGT();
  const [initialText] = useState(props.initialText);
  const input = useRef<TextInputInstance | null>(null);
  const stopRevealing = useRef<(() => void) | null>(null);
  const reveal = () => {
    stopRevealing.current?.();
    stopRevealing.current = props.reveal?.(input.current) ?? null;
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
        onChangeText={props.onChangeText}
      />
    </View>
  );
}
