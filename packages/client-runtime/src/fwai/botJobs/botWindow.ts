// fwai: what fwai Bot's window shows while it keeps jobs. Talking there is like talking to one
// person: what the user said, what the Bot said, and cards that wait for the user. Everything else is
// left out, also a kind of row nobody has thought of yet. The records stay in the panel, the job's
// details and its thread. The web, desktop and phone apps all draw from this one rule.
import type {
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2RunStatus,
} from "@t3tools/contracts";
import {
  htmlRenderFromToolItem,
  mcpAppFromToolItem,
  sentMessageFromToolItem,
} from "@t3tools/shared/toolOutput";

import { resolveUserMessagePresentation } from "../../userMessage.ts";

type Row = OrchestrationV2ProjectedTurnItem;
type Item = Row["item"];
type UserMessage = Extract<Item, { type: "user_message" }>;

const isOver = (status: Item["status"]) =>
  status === "completed" ||
  status === "failed" ||
  status === "cancelled" ||
  status === "interrupted";

/** What a person typed, here or as a guest; not a schedule's, an agent's or fwai's own message. */
const usersOwn = (item: UserMessage): boolean => {
  const { attribution } = resolveUserMessagePresentation({
    ...item,
    id: item.messageId,
    role: "user",
  });
  return (
    (attribution === null || attribution === "guest") &&
    item.linkedSender === undefined &&
    item.idleCompaction === undefined
  );
};

const isCommand = (item: UserMessage) => /^\/[\p{L}\p{N}]/u.test(item.text.trimStart());

/** Claude says its own error as the agent's words, right before the turn fails with it. */
const CLI_ERROR =
  /^(?:API Error(?::| \()|(?:Not logged in|Invalid API key|OAuth token \w+) · |Please run \/login · |Credit balance is too low$|You've hit your [\w ]*limit(?: · |$))/;
const saysFailure = (
  { text, attachments }: Extract<Item, { type: "assistant_message" }>,
  failure: string,
) => {
  const said = text.trim();
  return (attachments?.length ?? 0) === 0 && (said === failure.trim() || CLI_ERROR.test(said));
};

/** `commanded`: in a turn the user started with a `/` command, whose result they asked to see. */
function isShown(item: Item, commanded: boolean): boolean {
  switch (item.type) {
    case "user_message":
      return usersOwn(item);
    case "assistant_message":
      return item.text.trim() !== "" || (item.attachments?.length ?? 0) > 0;
    case "proposed_plan":
      return true;
    case "dynamic_tool":
      return (
        sentMessageFromToolItem(item) !== undefined ||
        htmlRenderFromToolItem(item) !== undefined ||
        mcpAppFromToolItem(item) !== undefined
      );
    case "secret_request":
      return item.secretStatus === "pending";
    case "link_request":
      return item.linkStatus === "pending";
    case "handoff_request":
      return item.handoffStatus === "pending";
    case "feedback_request":
      return item.feedbackStatus === "pending";
    case "user_input_request":
    case "approval_request":
      return !isOver(item.status);
    case "compaction":
    case "system_notice":
      return commanded;
    default:
      return false;
  }
}

const plain = new WeakMap<Row, Row>();
/** The user's message without the notes that hang on it: another model, a new session, a steer. */
function plainMessage(row: Row, item: UserMessage): Row {
  const steers = item.inputIntent === "steer" || item.inputIntent === "promoted_queued_to_steer";
  if (item.modelSwitch === undefined && item.freshContext !== true && !steers) return row;
  let made = plain.get(row);
  if (made === undefined) {
    const { modelSwitch: _, freshContext: __, ...rest } = item;
    made = { ...row, item: steers ? { ...rest, inputIntent: "turn_start" } : rest };
    plain.set(row, made);
  }
  return made;
}

const aside = new WeakMap<Row, Row>();
/**
 * Apps fold a turn's words before its last ones, and those of an attempt that the user's words cut
 * short, by the rows they see; here `botTurns` folds them, which knows the steps between them.
 */
function saidOnItsOwn(row: Row, item: Extract<Item, { type: "assistant_message" }>): Row {
  let made = aside.get(row);
  if (made === undefined) {
    made = { ...row, item: { ...item, delivery: "async", nodeId: null } };
    aside.set(row, made);
  }
  return made;
}

/** The window's rows: only the conversation; what the Bot said on the way folds in `botTurns`. */
export function botWindowItems(rows: ReadonlyArray<Row>): ReadonlyArray<Row> {
  const commanded = new Set<string>();
  const failures = new Map<string, string>();
  /** The last words of each turn: the error is never followed by more. */
  const lastWords = new Map<string, Item>();
  for (const { item } of rows) {
    if (item.runId === null) continue;
    if (item.type === "error") failures.set(item.runId, item.failure.message);
    if (item.type === "assistant_message" && item.text.trim() !== "")
      lastWords.set(item.runId, item);
  }
  const kept: Row[] = [];
  for (const row of rows) {
    const { item } = row;
    if (item.type === "user_message" && item.runId !== null && usersOwn(item) && isCommand(item)) {
      commanded.add(item.runId);
    }
    const failure = item.runId === null ? undefined : failures.get(item.runId);
    if (
      item.type === "assistant_message" &&
      failure !== undefined &&
      lastWords.get(item.runId!) === item &&
      saysFailure(item, failure)
    )
      continue;
    if (isShown(item, item.runId !== null && commanded.has(item.runId))) kept.push(row);
  }
  const last = new Map<string | null, Row>();
  for (const row of kept) {
    if (row.item.type === "assistant_message") last.set(row.item.runId, row);
  }
  return kept.map((row) => {
    const { item } = row;
    if (item.type === "user_message") return plainMessage(row, item);
    if (item.type !== "assistant_message" || item.runId === null) return row;
    return last.get(item.runId) === row ? row : saidOnItsOwn(row, item);
  });
}

/** Rows an app makes itself around the items: how long a turn worked, its folds, a setup's steps. */
const ROW_KINDS: ReadonlySet<string> = new Set([
  "message",
  "assistant-meta",
  "sent-message",
  "html-render",
  "mcp-app",
  "proposed-plan",
  // Cards that wait for the user.
  "event",
  "work",
  "activity-group",
  // The result of the user's own command.
  "context-compaction",
  "fwai-assistant",
  // The only sign that the Bot is at it.
  "thinking",
]);

type AppRow = { readonly kind: string } | { readonly type: string };

/** An app's own rows for the window: those of the conversation, and a plain sign of thinking. */
export function botWindowRows<T extends AppRow>(rows: ReadonlyArray<T>): T[] {
  return rows.flatMap((row) => {
    const kind = "kind" in row ? row.kind : row.type;
    if (!ROW_KINDS.has(kind)) return [];
    if (kind !== "thinking") return [row];
    const {
      label: _,
      groupId: __,
      expanded: ___,
      providerStartingLabel: ____,
      providerStartingDriver: _____,
      ...bare
    } = row as T & Record<string, unknown>;
    return [bare as unknown as T];
  });
}

interface WindowRun {
  readonly id: string;
  readonly status: OrchestrationV2RunStatus;
  readonly userMessageId: string;
}

const WORKING: ReadonlySet<OrchestrationV2RunStatus> = new Set([
  "preparing",
  "starting",
  "running",
  "waiting",
]);

export const isWorkingRun = ({ status }: Pick<WindowRun, "status">): boolean => WORKING.has(status);

/**
 * Whether the Bot works at something no user asked for, such as a schedule or a note of fwai's, and
 * has said nothing yet: then nothing tells that it does.
 */
export function worksUnasked(runs: ReadonlyArray<WindowRun>, rows: ReadonlyArray<Row>): boolean {
  const run = runs.findLast(isWorkingRun);
  if (run === undefined) return false;
  const inRun = rows.filter(({ item }) => item.runId === run.id);
  const start = inRun.find(
    ({ item }) => item.type === "user_message" && item.messageId === run.userMessageId,
  );
  // A message that just went out may not have its row yet.
  const unasked =
    start === undefined
      ? inRun.some(({ item }) => item.type === "notification")
      : start.item.type === "user_message" && !usersOwn(start.item);
  return unasked && botWindowItems(inRun).length === 0;
}

/** What still waits for its turn there: the user's own messages. */
export const botWindowQueue = <
  T extends {
    readonly messageId: string;
    readonly message?: Omit<Parameters<typeof resolveUserMessagePresentation>[0], "id" | "role">;
  },
>(
  queued: ReadonlyArray<T>,
): ReadonlyArray<T> =>
  queued.filter(({ messageId, message }) => {
    if (message === undefined) return true;
    const { attribution } = resolveUserMessagePresentation({
      ...message,
      id: messageId,
      role: "user",
    });
    return attribution === null || attribution === "guest";
  });
