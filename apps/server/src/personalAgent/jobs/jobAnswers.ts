// fwai: a job's questions and the cards that ask them as options blocks, and answers read back from
// the lines those send.
import type { FwaiJobConsent } from "@t3tools/contracts";
import type { InlineOptionsQuestion } from "@t3tools/shared/fwaiInlineOptionsBlock";
import { inlineAnswersFromMessage } from "@t3tools/shared/fwaiInlineOptionsMessage";

import { cardsOf, type ItemOf, type QuestionCard } from "./jobModel.ts";

export const bare = (text: string) => text.replaceAll(/[\s?？:：.。!！]+/gu, "").toLowerCase();
export const same = (left: string, right: string) => {
  return bare(left) === bare(right);
};

/** Without the "(recommended)" an owner writes into an option itself. */
export const plainOption = (option: string) =>
  option.replace(/\s*[(（]\s*(?:recommended|推荐)\s*[)）]\s*$/iu, "").trim();

/** Whether an option as it was picked or offered is the one marked as consent. */
export const isOption = (consent: FwaiJobConsent, option: string) =>
  same(plainOption(option), plainOption(consent.option));

/** What a card asks, in the words the user reads there. */
export const cardText = ({ label, over, question }: QuestionCard) =>
  question ?? (over === undefined || same(over, label) ? label : `${over} [${label}]`);

export const cardAsOptions = (card: QuestionCard): InlineOptionsQuestion => ({
  id: card.optionsId,
  label: card.label,
  ...(card.question === undefined ? {} : { question: card.question }),
  multiple: card.multiple,
  options: card.options.map((label) => ({ label, recommended: false })),
});

/** The item as its card has it; one asked in words has no options and is answered by words. */
export const asOptions = (item: ItemOf<"question">): InlineOptionsQuestion => ({
  id: `i${item.id}`,
  label: item.body.label ?? item.body.text,
  ...(same(item.body.text, item.body.label ?? "") ? {} : { question: item.body.text }),
  multiple: item.body.multiple === true,
  options: item.body.options.map((label) => ({ label, recommended: false })),
});

/** An answer as the options it picks, where it is a card's whole line: "Merge: now" is "now". */
export const answerIn = (item: ItemOf<"question">, words: string): string => {
  for (const card of [asOptions(item), ...cardsOf(item).map(cardAsOptions)]) {
    const { selections, custom } = inlineAnswersFromMessage([card], words);
    const picked = selections[card.id] ?? [];
    if (picked.length > 0) return picked.join(", ");
    if (custom[card.id] !== undefined) return custom[card.id]!;
  }
  return words;
};
