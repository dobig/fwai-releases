// fwai: a question's options and "Other", as rows to pick from: in a reply's card, and where one of
// fwai Bot's jobs asks the same thing.
import {
  inlineOtherAnswer,
  type InlineOptionsAnswers,
  type InlineOptionsQuestion,
} from "@t3tools/client-runtime/fwai/inline-options/inlineOptions";
import { useGT } from "gt-react";
import { type ReactNode, useId, useRef } from "react";

import { Badge } from "../../components/ui/badge";
import { CheckboxMark } from "../../components/ui/checkbox";
import { Textarea } from "../../components/ui/textarea";
import { cn } from "../../lib/utils";

const CHOICE =
  "flex w-full gap-2.5 rounded-md px-2 py-1.5 text-start text-sm outline-none transition-colors duration-150 focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-primary/25";

/** The rows only; the caller gives the group its frame, role and name. */
export function InlineOptionsChoices({
  question,
  answers,
  enabled,
  closed,
  onPick,
  onToggleOther,
  onOtherText,
}: {
  readonly question: InlineOptionsQuestion;
  readonly answers: InlineOptionsAnswers;
  readonly enabled: boolean;
  /** It has its answer, or takes none any more. */
  readonly closed: boolean;
  readonly onPick: (label: string) => void;
  readonly onToggleOther: () => void;
  readonly onOtherText: (text: string) => void;
}) {
  const gt = useGT();
  const focusOther = useRef(false);
  const otherInputId = useId();
  const descriptionId = useId();
  const picked = answers.selections[question.id] ?? [];
  // A question without options is answered in words, so there is nothing to open first.
  const inWords = question.options.length === 0;
  const otherOpen = inWords || question.id in answers.custom;
  // An open, empty "Other" is not an answer yet, so a pick it has not replaced stays the only mark.
  const otherChecked =
    inlineOtherAnswer(answers, question.id) !== null || (otherOpen && picked.length === 0);
  const otherLabel = gt({ context: "a choice that lets the user type their own answer" })`Other`;
  const choice = (checked: boolean) =>
    cn(
      CHOICE,
      checked ? "text-foreground" : "text-foreground/75",
      enabled ? "cursor-pointer hover:bg-muted/40" : "cursor-default",
      !enabled && !checked && "opacity-60",
    );
  const mark = (checked: boolean): ReactNode => (
    <span className="pointer-events-none flex h-5 shrink-0 items-center">
      {question.multiple ? (
        <CheckboxMark checked={checked} variant="contrast" />
      ) : (
        <RadioMark checked={checked} />
      )}
    </span>
  );
  const role = question.multiple ? "checkbox" : "radio";
  return (
    <>
      {question.options.map((option, index) => {
        const checked = picked.includes(option.label);
        const describedBy =
          option.description === undefined ? undefined : `${descriptionId}-${index}`;
        return (
          <button
            key={option.label}
            type="button"
            role={role}
            aria-checked={checked}
            aria-describedby={describedBy}
            disabled={!enabled}
            onClick={() => onPick(option.label)}
            className={cn(choice(checked), "items-start")}
          >
            {mark(checked)}
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="font-medium wrap-anywhere">{option.label}</span>
              {describedBy !== undefined ? (
                <span
                  id={describedBy}
                  aria-hidden
                  className="text-xs whitespace-pre-line text-muted-foreground wrap-anywhere"
                >
                  {option.description}
                </span>
              ) : null}
            </span>
            {option.recommended ? (
              <Badge variant="secondary" size="sm" className="shrink-0">
                {gt({ context: "an option the agent suggests" })`Recommended`}
              </Badge>
            ) : null}
          </button>
        );
      })}
      {inWords ? null : (
        <button
          type="button"
          role={role}
          aria-checked={otherChecked}
          aria-controls={otherOpen && !closed ? otherInputId : undefined}
          disabled={!enabled}
          onClick={() => {
            focusOther.current = !otherOpen;
            onToggleOther();
          }}
          className={cn(choice(otherChecked), "items-center")}
        >
          {mark(otherChecked)}
          <span className="min-w-0 flex-1 font-medium">{otherLabel}</span>
        </button>
      )}
      {otherOpen && !closed ? (
        <div className={inWords ? "p-1" : "ps-9 pe-1 pb-1"}>
          <Textarea
            id={otherInputId}
            ref={(node: HTMLTextAreaElement | null) => {
              if (node === null || !focusOther.current) return;
              focusOther.current = false;
              node.focus();
            }}
            size="sm"
            rows={1}
            aria-label={`${question.label}: ${otherLabel}`}
            placeholder={gt`Your answer`}
            disabled={!enabled}
            value={answers.custom[question.id] ?? ""}
            onChange={(event) => onOtherText(event.target.value)}
          />
        </div>
      ) : null}
      {otherOpen && closed ? (
        <div className="ps-9 pe-2 pb-1.5 text-sm text-foreground wrap-anywhere">
          {inlineOtherAnswer(answers, question.id)}
        </div>
      ) : null}
    </>
  );
}

function RadioMark({ checked }: { checked: boolean }) {
  return (
    <span
      aria-hidden
      className={cn(
        "relative inline-flex size-4.5 shrink-0 items-center justify-center rounded-full border border-foreground/55 bg-background not-dark:bg-clip-padding sm:size-4 dark:bg-input/32",
        checked ? "shadow-none" : "shadow-xs/5",
      )}
    >
      {checked ? (
        <span className="-inset-px absolute flex items-center justify-center rounded-full bg-primary before:size-2 before:rounded-full before:bg-primary-foreground sm:before:size-1.5 forced-colors:bg-[Highlight]" />
      ) : null}
    </span>
  );
}
