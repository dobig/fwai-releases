import {
  CHAT_BOT_FAILURE_DETAIL_MAX_LENGTH,
  type ChatBotDeliveryFailure,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";

// fwai: why a group request failed, as the group's starter and the AI's owner read it. The
// provider's error goes to other accounts, so it is cut short and cleared of what may identify
// this computer or unlock something.

const REDACTIONS: ReadonlyArray<readonly [RegExp, string]> = [
  // Header and key=value secrets first, before their values look like anything else.
  [/\b(bearer|basic)\s+[\w.~+/=-]+/gi, "$1 [redacted]"],
  [
    /\b(api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|password|passwd|authorization)(["']?\s*[:=]\s*["']?)[^\s"',;&)]+/gi,
    "$1$2[redacted]",
  ],
  // Well-known key shapes: OpenAI/Anthropic style, GitHub, Slack, AWS, JWTs.
  [/\b(sk|pk|rk)-[\w-]{8,}/g, "[redacted]"],
  [/\bgh[pousr]_[A-Za-z0-9]{16,}/g, "[redacted]"],
  [/\bxox[abposr]-[\w-]{8,}/g, "[redacted]"],
  [/\bAKIA[0-9A-Z]{16}\b/g, "[redacted]"],
  [/\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}/g, "[redacted]"],
  // Long opaque runs of hex or base64: keys, signatures, session ids.
  [/\b[A-Fa-f0-9]{32,}\b/g, "[redacted]"],
  [/\b[A-Za-z0-9+/_-]{40,}={0,2}/g, "[redacted]"],
  // URL query strings carry tokens; the host and path stay readable.
  [/(https?:\/\/[^\s?#]+)\?[^\s#)"']*/gi, "$1"],
  // file: URLs are paths too; the rule below leaves what follows a `:` or `/` alone.
  [/\bfile:\/*[^\s"'`)]+/gi, "[path]"],
  // Home paths, and any absolute path of two parts or more that is not a URL's.
  [/~(?:\/[^\s"'`:;,)]+)+/g, "[path]"],
  [/(?<![\w:/.~-])\/[^\s"'`:;,()/]+(?:\/[^\s"'`:;,)]+)+/g, "[path]"],
  [/\b[A-Za-z]:\\(?:[^\s"'`:;,)\\]+\\?)+/g, "[path]"],
];

/** Text from this computer as the group may read it: one paragraph, cleaned and cut to `max`. */
export function cleanForGroup(text: string, max: number): string | undefined {
  let cleaned = text.replace(/\s+/g, " ").trim();
  for (const [pattern, replacement] of REDACTIONS) {
    cleaned = cleaned.replace(pattern, replacement);
  }
  if (cleaned.length === 0) return undefined;
  if (cleaned.length <= max) return cleaned;
  return `${cleaned.slice(0, max - 1).trimEnd()}…`;
}

/** The provider's error as the group may read it. */
const cleanFailureDetail = (text: string) =>
  cleanForGroup(text, CHAT_BOT_FAILURE_DETAIL_MAX_LENGTH);

/**
 * Why a run gave no answer: a failed run is the model's or provider's error, its newest error
 * item the text; anything else (interrupted, or no text) is `unknown`.
 */
export function runFailure(
  run: Pick<OrchestrationV2Run, "id" | "status"> | undefined,
  turnItems: ReadonlyArray<OrchestrationV2TurnItem>,
): ChatBotDeliveryFailure {
  if (run === undefined || run.status !== "failed") return { reason: "unknown" };
  const error = turnItems
    .filter(
      (item): item is Extract<OrchestrationV2TurnItem, { readonly type: "error" }> =>
        item.runId === run.id && item.type === "error",
    )
    .toSorted((left, right) => right.ordinal - left.ordinal)[0];
  const detail = error === undefined ? undefined : cleanFailureDetail(error.failure.message);
  return { reason: "model_error", ...(detail === undefined ? {} : { detail }) };
}
