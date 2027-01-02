// fwai: the language a job's agents write to the user in, told from what the user wrote lately. An
// agent told to use "the user's language" often keeps to that of its English brief, so the brief
// names the language, and says so in it.

/** Each with the rule in its own words, which a model follows more surely than a name. */
const LANGUAGES = {
  zh: ["Chinese (中文)", "步骤名、步骤说明、提问和汇报都用中文写。"],
  ja: [
    "Japanese (日本語)",
    "ステップ名、ステップの説明、質問、報告はすべて日本語で書いてください。",
  ],
  ko: ["Korean (한국어)", "단계 이름, 단계 설명, 질문, 보고는 모두 한국어로 쓰세요."],
  ru: ["Russian (русский)", "Названия и описания шагов, вопросы и отчёты пиши по-русски."],
  de: ["German (Deutsch)", "Schreibe Schritte, Notizen, Fragen und Berichte auf Deutsch."],
  es: [
    "Spanish (español)",
    "Escribe los pasos, las notas, las preguntas y los informes en español.",
  ],
  fr: [
    "French (français)",
    "Écris les étapes, les notes, les questions et les rapports en français.",
  ],
  pl: ["Polish (polski)", "Kroki, notatki, pytania i raporty pisz po polsku."],
  pt: [
    "Portuguese (português)",
    "Escreva as etapas, as notas, as perguntas e os relatórios em português.",
  ],
  sv: ["Swedish (svenska)", "Skriv steg, anteckningar, frågor och rapporter på svenska."],
  en: ["English", "Write steps, notes, questions and reports in English."],
} as const;

export interface JobLanguage {
  readonly name: string;
  readonly rule: string;
}

const NOT_YET: Readonly<Record<keyof typeof LANGUAGES, string>> = {
  zh: "先不要",
  ja: "まだしない",
  ko: "아직 하지 않기",
  ru: "Пока нет",
  de: "Noch nicht",
  es: "Todavía no",
  fr: "Pas encore",
  pl: "Jeszcze nie",
  pt: "Ainda não",
  sv: "Inte än",
  en: "Not yet",
};
/** What a yes is offered with where the Bot named no other option. */
export const notYet = (language: JobLanguage | null): string =>
  Object.entries(NOT_YET).find(
    ([key]) => LANGUAGES[key as keyof typeof LANGUAGES][0] === language?.name,
  )?.[1] ?? NOT_YET.en;

const count = (text: string, pattern: RegExp) => text.match(pattern)?.length ?? 0;
/** Words that no other language here has as often; Latin letters alone do not tell. */
const COMMON: ReadonlyArray<readonly [keyof typeof LANGUAGES, RegExp]> = [
  ["en", /\b(?:the|and|is|are|to|of|please|this|that|it|with|for|you|when|what|not|fix|add)\b/giu],
  ["de", /\b(?:der|die|das|und|ist|nicht|bitte|ein|eine|mit|für|auf|ich|wenn|den|noch)\b/giu],
  ["es", /\b(?:el|los|las|que|por|para|con|una|está|más|cuando|del|esto|pero|hay)\b/giu],
  ["fr", /\b(?:le|les|des|est|une|pour|dans|que|avec|pas|sur|vous|plaît|quand|ça)\b/giu],
  ["pl", /\b(?:jest|nie|się|na|proszę|że|do|jak|to|czy|dla|oraz|przy)\b/giu],
  ["pt", /\b(?:não|uma|para|com|está|os|você|mais|quando|isso|por|favor|da|do|em)\b/giu],
  ["sv", /\b(?:och|är|att|det|inte|en|för|med|på|som|när|den|jag|snälla)\b/giu],
];

/** What is the same in any language: code, links, paths and file names. */
const withoutCode = (text: string) =>
  text
    .replaceAll(/```[\s\S]*?(?:```|$)|`[^`\n]*`/gu, " ")
    .replaceAll(/\b[a-z][a-z0-9+.-]*:\/\/\S+/giu, " ")
    .replaceAll(/[\w@~.-]*[\\/][\w@~.\\/-]+|\b[\w-]+\.[a-z]\w{0,5}\b/giu, " ");

const languageIn = (text: string): keyof typeof LANGUAGES | null => {
  const words = withoutCode(text);
  if (count(words, /[\p{Script=Hiragana}\p{Script=Katakana}]/gu) >= 2) return "ja";
  if (count(words, /\p{Script=Hangul}/gu) >= 2) return "ko";
  const latin = count(words, /\p{Script=Latin}{2,}/gu);
  const han = count(words, /\p{Script=Han}/gu);
  // "把 login page 改一下" is Chinese; an English sentence can name something Chinese.
  if (han >= 2 && han * 2 >= latin) return "zh";
  if (count(words, /\p{Script=Cyrillic}{2,}/gu) > latin) return "ru";
  if (latin < 3) return null;
  const scores = COMMON.map(([language, common]) => [language, count(words, common)] as const);
  const best = scores.reduce((most, one) => (one[1] > most[1] ? one : most));
  return best[1] === 0 ? null : best[0];
};

/** The first of `texts`, the user's latest first, that tells; a "yes" or a link does not. */
export const languageOf = (texts: ReadonlyArray<string>): JobLanguage | null => {
  for (const text of texts) {
    const language = languageIn(text);
    if (language !== null) {
      const [name, rule] = LANGUAGES[language];
      return { name, rule };
    }
  }
  return null;
};
