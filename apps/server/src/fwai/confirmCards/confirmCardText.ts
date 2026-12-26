// fwai: what a confirm card says (the permissions design §7c), written by the server from the
// tool, its permissions and its arguments. The AI's own reason is shown apart, marked unchecked.
import {
  FWAI_CONFIRM_CARD_ARGUMENTS_MAX,
  type FwaiConfirmCardNeed,
  type FwaiConfirmCardRequester,
  type FwaiPermissionId,
  fwaiPermissionSpec,
} from "@t3tools/contracts";
import { agentMcpToolName } from "@t3tools/shared/fwaiMcpNames";

const NOTE_MAX = 400;
/** Every field shows at least this much, however many there are. */
const FIELD_MIN = 80;

const cut = (text: string, max: number) => (text.length <= max ? text : `${text.slice(0, max)}…`);

/**
 * Keys whose string values are secrets in plain text: the card names them, never shows them. The
 * name may be prefixed (`GITHUB_TOKEN`, `X-API-Key`, `accessToken`); one that only refers to a
 * secret (`secretRef`, `secretName`, `tokenCount`) does not end in such a word.
 */
const SECRET_KEY =
  /(?:^|[_-])(password|passwd|passphrase|secret|token|api[_-]?key|private[_-]?key|credentials?|authorization|cookie)s?$/i;

const isSecretKey = (key: string) => SECRET_KEY.test(key.replace(/([a-z0-9])([A-Z])/g, "$1_$2"));

const masked = (value: string) => `[hidden: ${value.length} characters]`;

/** A copy with secret values masked; `value` counts as one under a secret, or in a secret tool. */
const maskSecrets = (value: unknown, secretContext: boolean, depth = 0): unknown => {
  if (depth > 8) return value;
  if (Array.isArray(value)) return value.map((item) => maskSecrets(item, secretContext, depth + 1));
  if (value === null || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [key, inner] of Object.entries(value)) {
    const secretKey = isSecretKey(key) || (secretContext && key === "value");
    out[key] =
      secretKey && typeof inner === "string"
        ? masked(inner)
        : maskSecrets(inner, secretContext || /secret/i.test(key), depth + 1);
  }
  return out;
};

export interface CardArguments {
  readonly arguments: string;
  readonly truncated: ReadonlyArray<{ readonly field: string; readonly omitted: number }>;
  readonly note: string | undefined;
}

/**
 * The arguments a card shows: the AI's `reason` is its note, not part of the call. Each field is
 * cut to its share of the space so a long one cannot push the others off the card.
 */
export const cardArguments = (
  tool: string,
  args: Readonly<Record<string, unknown>>,
): CardArguments => {
  const { reason, ...rest } = args;
  const shown = maskSecrets(rest, /secret/i.test(tool)) as Record<string, unknown>;
  const fields = Object.entries(shown).map(
    ([field, value]) => [field, JSON.stringify(value, null, 2) ?? "null"] as const,
  );
  const share = Math.max(
    FIELD_MIN,
    Math.floor(FWAI_CONFIRM_CARD_ARGUMENTS_MAX / Math.max(1, fields.length)),
  );
  // What short fields leave over goes to the long ones.
  const long = fields.filter(([, text]) => text.length > share).length;
  const spare = fields.reduce((sum, [, text]) => sum + Math.max(0, share - text.length), 0);
  const limit = long === 0 ? share : share + Math.floor(spare / long);
  const truncated: Array<{ field: string; omitted: number }> = [];
  const lines = fields.map(([field, text]) => {
    if (text.length <= limit) return `  ${JSON.stringify(field)}: ${text}`;
    truncated.push({ field, omitted: text.length - limit });
    return `  ${JSON.stringify(field)}: ${text.slice(0, limit)}…`;
  });
  return {
    arguments: fields.length === 0 ? "{}" : `{\n${lines.join(",\n")}\n}`,
    truncated,
    note:
      typeof reason === "string" && reason.trim().length > 0
        ? cut(reason.trim(), NOTE_MAX)
        : undefined,
  };
};

/** ⚙: one approval keeps working for every later thread; the card must say so (§7c). */
export const isLasting = (permissions: ReadonlyArray<FwaiPermissionId>) =>
  permissions.some((permission) => fwaiPermissionSpec(permission)?.persistent === true);

const LASTING_TEXT =
  "Once approved this keeps working: it changes what the environment runs from now on, in every thread.";

/** Who asked, in English: the same data clients put in their own words. */
const requesterText = (requester: FwaiConfirmCardRequester) => {
  if (requester.kind === "generic") {
    return `A group chat request asked ${requester.bot ?? "your AI"}`;
  }
  const group = requester.group === undefined ? "" : ` in "${requester.group}"`;
  const asked = (() => {
    switch (requester.kind) {
      case "schedule":
        return `The scheduled task "${requester.scheduleName}"${group}, made by ${requester.person}, asked ${requester.bot}`;
      case "agent":
        return `${requester.agentName} (another AI)${group}, for ${requester.person}, asked ${requester.bot}`;
      case "user":
        return `${requester.person}${group} asked ${requester.bot}`;
    }
  })();
  return requester.request === undefined ? asked : `${asked}: ${requester.request}`;
};

const NEED_TARGET = {
  thread: "a thread other than this one",
  project: "a project other than this thread's",
  environment: "another environment",
  repository: "another repository",
} as const;

/** What approving it lets the call do, in English: the same data clients put in their own words. */
const cardNeedText = (input: {
  readonly tool: string;
  readonly permissions: ReadonlyArray<FwaiPermissionId>;
  readonly need?: FwaiConfirmCardNeed | undefined;
}) => {
  switch (input.need?.kind) {
    case "vault-list":
      return "See the names of the entries in your vault (not their values)";
    case "vault-use":
      return `Use "${input.need.name}" from your vault`;
    case "secret-input":
      return "Type a secret saved for this thread into a page";
    case "elsewhere":
      return `Reach ${NEED_TARGET[input.need.target]}`;
    case undefined:
      return input.permissions.length === 0
        ? `Use the tool ${agentMcpToolName(input.tool)}`
        : input.permissions
            .map((permission) => fwaiPermissionSpec(permission).description)
            .join(" ");
  }
};

/** The whole card in English, for bots, logs and clients without the structured view. */
export const cardSummary = (input: {
  readonly tool: string;
  readonly permissions: ReadonlyArray<FwaiPermissionId>;
  readonly requester?: FwaiConfirmCardRequester | undefined;
  readonly question?: string | undefined;
  readonly need?: FwaiConfirmCardNeed | undefined;
  readonly arguments: string;
  readonly truncated?: ReadonlyArray<{ readonly field: string; readonly omitted: number }>;
  readonly note?: string | undefined;
}) =>
  [
    input.requester === undefined
      ? "An agent asks for your approval."
      : requesterText(input.requester),
    `Needs: ${cardNeedText(input)}`,
    ...(input.question === undefined ? [] : [input.question]),
    ...(isLasting(input.permissions) ? [LASTING_TEXT] : []),
    `Tool: ${agentMcpToolName(input.tool)}`,
    ...input.permissions.map(
      (permission) => `Permission ${permission}: ${fwaiPermissionSpec(permission).description}`,
    ),
    // Before the arguments, which can be long: a card that clips its text keeps the note.
    ...(input.note === undefined
      ? []
      : [`AI's note (written by the AI, not checked): ${input.note}`]),
    `Arguments: ${input.arguments}`,
    ...(input.truncated === undefined || input.truncated.length === 0
      ? []
      : [
          `Cut short: ${input.truncated
            .map(({ field, omitted }) => `${field} (${omitted} characters left out)`)
            .join(", ")}`,
        ]),
  ].join("\n");

/** What the agent is told when its call waits on a card it may retry. */
export const PENDING_RETRY_TEXT =
  "Awaiting the owner's confirmation. A card asking them is open; once they approve it, retry this same call with the same arguments and it will go through. Do not try another way to do it.";
