// fwai: one ```options block of a reply. Shared by the clients, which draw it as a card, and read
// aloud, which reads its question and choices instead of skipping it as code.

export interface InlineOption {
  readonly label: string;
  readonly recommended: boolean;
  /** What choosing it leads to, in the lines indented under it. */
  readonly description?: string;
}

export interface InlineOptionsQuestion {
  readonly id: string;
  /** Short name for the question; answers name it when it has no `question`. */
  readonly label: string;
  /** The full question, line breaks kept. */
  readonly question?: string;
  readonly detail?: string;
  readonly multiple: boolean;
  readonly options: ReadonlyArray<InlineOption>;
}

const RECOMMENDED_MARKER = /\s*[(（]\s*(?:recommended|推荐)\s*[)）]\s*$/iu;
const FIELD = /^([A-Za-z]+)\s*[:：]\s*(.*)$/u;
const OPTION = /^[-*+]\s+(.+)$/u;
/** `question: |` and the like: the text starts on the next line. */
const BLOCK_START = /^[|>]-?$/u;
/** Lines indented this much past the first option describe the option above them. */
const DESCRIPTION_INDENT = 2;

function optionLine(text: string): { label: string; recommended: boolean } | null {
  const option = OPTION.exec(text);
  if (!option) return null;
  const body = option[1]!.trim();
  return {
    label: body.replace(RECOMMENDED_MARKER, "").trim(),
    recommended: RECOMMENDED_MARKER.test(body),
  };
}

/** The format before questions: `id`, `label`, `multiple` and `- choice` lines, nothing else. */
function parseLegacyBlock(code: string): InlineOptionsQuestion | null {
  let id: string | null = null;
  let label: string | null = null;
  let multiple = false;
  const options: InlineOption[] = [];
  for (const raw of code.split("\n")) {
    const line = raw.trim();
    if (line.length === 0) continue;
    const option = optionLine(line);
    if (option) {
      if (option.label.length === 0) return null;
      if (options.some((existing) => existing.label === option.label)) return null;
      options.push(option);
      continue;
    }
    const field = FIELD.exec(line);
    if (!field || options.length > 0) return null;
    const value = field[2]!.trim();
    switch (field[1]!.toLowerCase()) {
      case "id":
        id = value;
        break;
      case "label":
        label = value;
        break;
      case "multiple":
        if (!/^(?:true|false)$/iu.test(value)) return null;
        multiple = value.toLowerCase() === "true";
        break;
      default:
        return null;
    }
  }
  if (!id || !label || options.length < 2) return null;
  return { id, label, multiple, options };
}

/** Text of the block and where it starts in the block's code. */
interface Piece {
  readonly text: string;
  readonly at: number;
}

interface ParsedOption {
  readonly label: Piece;
  readonly recommended: boolean;
  readonly description: Piece[];
}

/** A block in the format with questions, and where each text it shows sits in its code. */
interface ParsedBlock {
  readonly question: InlineOptionsQuestion;
  readonly heading: ReadonlyArray<Piece>;
  readonly detail: ReadonlyArray<Piece>;
  readonly options: ReadonlyArray<ParsedOption>;
}

const TEXT_FIELDS = new Set(["question", "detail"]);
const KNOWN_FIELDS = new Set(["id", "label", "question", "detail", "multiple"]);

const joined = (pieces: ReadonlyArray<Piece>) => pieces.map((piece) => piece.text).join("\n");
const oneLine = (text: string) => text.replace(/\s+/gu, " ").trim();

function parseQuestionBlock(code: string): ParsedBlock | null {
  const values = new Map<string, string>();
  const texts: Record<string, Piece[]> = { question: [], detail: [] };
  let labelPiece: Piece | null = null;
  let continued: Piece[] | null = null;
  let optionIndent: number | null = null;
  const options: ParsedOption[] = [];
  let lineAt = 0;
  for (const raw of code.split("\n")) {
    const at = lineAt;
    lineAt += raw.length + 1;
    const text = raw.trim();
    if (text.length === 0) continue;
    const indent = raw.length - raw.trimStart().length;
    const textAt = at + indent;
    const tail = (value: string): Piece => ({
      text: value,
      at: textAt + text.length - value.length,
    });
    if (optionIndent !== null) {
      const last = options.at(-1)!;
      if (indent >= optionIndent + DESCRIPTION_INDENT) {
        last.description.push({ text, at: textAt });
        continue;
      }
      const option = optionLine(text);
      if (!option) return null;
      if (option.label.length === 0) return null;
      if (options.some((existing) => existing.label.text === option.label)) return null;
      const body = OPTION.exec(text)![1]!.trim();
      options.push({
        label: { text: option.label, at: tail(body).at },
        recommended: option.recommended,
        description: [],
      });
      continue;
    }
    if (continued !== null && indent > 0) {
      continued.push({ text, at: textAt });
      continue;
    }
    const field = FIELD.exec(text);
    const name = field ? field[1]!.toLowerCase() : "";
    if (field && KNOWN_FIELDS.has(name)) {
      if (values.has(name)) return null;
      const value = field[2]!.trim();
      values.set(name, value);
      if (name === "label" && value.length > 0) labelPiece = tail(value);
      continued = TEXT_FIELDS.has(name) ? texts[name]! : null;
      if (continued !== null && value.length > 0 && !BLOCK_START.test(value))
        continued.push(tail(value));
      continue;
    }
    const option = optionLine(text);
    if (option) {
      if (option.label.length === 0) return null;
      optionIndent = indent;
      continued = null;
      const body = OPTION.exec(text)![1]!.trim();
      options.push({
        label: { text: option.label, at: tail(body).at },
        recommended: option.recommended,
        description: [],
      });
      continue;
    }
    if (continued === null) return null;
    continued.push({ text, at: textAt });
  }
  const id = values.get("id");
  const multiple = values.get("multiple");
  if (multiple !== undefined && !/^(?:true|false)$/iu.test(multiple)) return null;
  const question = joined(texts.question!);
  const detail = joined(texts.detail!);
  const label = values.get("label") || oneLine(question);
  if (!id || !label || options.length < 2) return null;
  return {
    question: {
      id,
      label,
      ...(question ? { question } : {}),
      ...(detail ? { detail } : {}),
      multiple: multiple?.toLowerCase() === "true",
      options: options.map((option) => {
        const description = joined(option.description);
        return {
          label: option.label.text,
          recommended: option.recommended,
          ...(description ? { description } : {}),
        };
      }),
    },
    heading: question ? texts.question! : labelPiece ? [labelPiece] : [],
    detail: texts.detail!,
    options,
  };
}

/**
 * The body of one ```options fence, or null when it is not a valid question. A block the format
 * before questions reads stays exactly as it read; only one it cannot read is read with
 * `question`, `detail`, descriptions under options and text over several lines.
 */
export function parseInlineOptionsBlock(code: string): InlineOptionsQuestion | null {
  return parseLegacyBlock(code) ?? parseQuestionBlock(code)?.question ?? null;
}

/** What a client shows as the card's heading: the question, else its label. */
export function inlineOptionsHeading(question: InlineOptionsQuestion): string {
  return question.question ?? question.label;
}

/**
 * Whether the block uses the format with questions: it shows the question, detail and option
 * descriptions; a block in the format before only gets its label as a small title.
 */
export function inlineOptionsHasQuestion(question: InlineOptionsQuestion): boolean {
  return (
    question.question !== undefined ||
    question.detail !== undefined ||
    question.options.some((option) => option.description !== undefined)
  );
}

/** The question on one line, as an answer message names it. */
export function inlineOptionsQuestionLine(question: InlineOptionsQuestion): string | null {
  return question.question === undefined ? null : oneLine(question.question);
}

/** Lines to read aloud and the offset in `code` of each of their characters, -1 where unknown. */
export interface InlineOptionsSpeech {
  readonly text: string;
  readonly sources: ReadonlyArray<number>;
}

/**
 * What read aloud says for a block in the format with questions: its question (or label), detail,
 * then each option and its description, one per line; no field names. A text over several lines
 * is read as one, so no pause is put where it only wraps. Null for any other block, which read
 * aloud treats as code.
 */
export function inlineOptionsBlockSpeech(code: string): InlineOptionsSpeech | null {
  if (parseLegacyBlock(code) !== null) return null;
  const parsed = parseQuestionBlock(code);
  if (parsed === null) return null;
  const texts = [
    parsed.heading,
    parsed.detail,
    ...parsed.options.flatMap((option) => [[option.label], option.description]),
  ].filter((pieces) => pieces.length > 0);
  let text = "";
  const sources: number[] = [];
  texts.forEach((pieces, textIndex) => {
    pieces.forEach((piece, pieceIndex) => {
      if (textIndex > 0 || pieceIndex > 0) {
        text += pieceIndex > 0 ? " " : "\n";
        sources.push(-1);
      }
      text += piece.text;
      for (let index = 0; index < piece.text.length; index++) sources.push(piece.at + index);
    });
  });
  return { text, sources };
}
