/** Chinese and Japanese end a sentence with full-width punctuation, which carries its own space. */
const ENDS_FULL_WIDTH = /[。！？：；]$/;

/** Shows sentences one after another, with a space between them where the language uses one. */
export function joinSentences(sentences: ReadonlyArray<string | null | undefined>): string {
  return sentences
    .filter((sentence): sentence is string => Boolean(sentence))
    .reduce(
      (text, sentence) =>
        text === "" || ENDS_FULL_WIDTH.test(text) ? text + sentence : `${text} ${sentence}`,
      "",
    );
}
