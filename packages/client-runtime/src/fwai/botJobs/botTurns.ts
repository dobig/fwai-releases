// fwai: how fwai Bot came to what it says in its window: its thoughts and steps, under "Thinking"
// while it works and under "Worked for" afterwards. There goes too what it said on the way, by the
// rule other threads fold replies with, except what asks the user to choose. They stay closed until
// the user opens them, and a turn that said nothing has none.
import type { OrchestrationV2ProjectedTurnItem, OrchestrationV2Run } from "@t3tools/contracts";
import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { parseInlineOptionsMessage } from "@t3tools/shared/fwaiInlineOptionsMessage";
import { resolveT3McpToolDefinition } from "@t3tools/shared/t3McpToolPresentation";
import {
  findTerminalTurnFoldAssistantIndex,
  selectRetainedTurnFoldAssistantIds,
  turnItemFoldReplyEntry,
  type TurnFoldReplyEntry,
} from "@t3tools/shared/turnFoldReplies";
import * as DateTime from "effect/DateTime";
import { type M, msg } from "gt-i18n";

import { turnItemIsWorkspacePreparation } from "../../state/turnItemPresentation.ts";
import { botWindowItems, isWorkingRun } from "./botWindow.ts";

type Row = OrchestrationV2ProjectedTurnItem;
type Item = Row["item"];
export type BotRun = Pick<OrchestrationV2Run, "id" | "status" | "startedAt" | "completedAt">;

/** A turn, or the part of it after the user spoke in between, as other threads split them. */
export interface BotTurn {
  readonly runId: string;
  /** Names its disclosure, so it stays as the user left it. */
  readonly key: string;
  /** Names "Thinking" of the same turn: opened there, it stays open afterwards. */
  readonly liveKey: string;
  readonly live: boolean;
  /** The user's message it follows; undefined when no message started it. */
  readonly after: string | undefined;
  /** Its thoughts and steps with all that shows of it, in order. */
  readonly rows: ReadonlyArray<Row>;
  readonly steps: ReadonlySet<Row>;
  /** Ids of what it said that shows only while it is open. */
  readonly folded: ReadonlySet<string>;
  /** Steps the server holds back until the turn is opened. */
  readonly deferred: ReadonlyArray<string>;
  readonly startedAt: number;
  readonly endedAt: number;
  readonly stopped: boolean;
  /** The user spoke in between, and this is what followed. */
  readonly continued: boolean;
}

const STEPS: ReadonlySet<Item["type"]> = new Set([
  "command_execution",
  "file_change",
  "file_search",
  "web_search",
]);
function isStep({ item }: Row, shown: ReadonlySet<string>): boolean {
  if (item.deferredWork !== undefined) return true;
  if (item.type === "reasoning") return item.text.trim() !== "" || item.textOmitted === true;
  if (item.type === "dynamic_tool") {
    // Handing work out is told by the list of jobs.
    return (
      !shown.has(item.id) && resolveT3McpToolDefinition(item.toolName)?.summaryAction !== "delegate"
    );
  }
  return STEPS.has(item.type) && !turnItemIsWorkspacePreparation(item);
}

/** Asked something of the user, which keeps the turn in view once the card is gone. */
const asksUser = ({ type }: Item) =>
  type === "secret_request" ||
  type === "link_request" ||
  type === "handoff_request" ||
  type === "feedback_request" ||
  type === "user_input_request";

const isSteer = (item: Item): item is Extract<Item, { type: "user_message" }> =>
  item.type === "user_message" &&
  (item.inputIntent === "steer" || item.inputIntent === "promoted_queued_to_steer");

const NOT_WORK: ReadonlySet<Item["type"]> = new Set(["checkpoint", "system_notice", "todo_list"]);

/** What a turn that is over said on the way to its last words, which other threads fold as well. */
function saidOnTheWay(own: ReadonlyArray<Row>, shown: ReadonlySet<string>): ReadonlySet<string> {
  const said = new Set<string>();
  const entries: TurnFoldReplyEntry[] = [];
  let deferredThrough = -1;
  for (const { item } of own) {
    deferredThrough = Math.max(deferredThrough, item.deferredWork?.lastOrdinal ?? -1);
    if (item.type === "assistant_message") {
      if (item.streaming) return new Set();
      if (!shown.has(item.id)) continue;
      const { delivery, phase, text } = item;
      entries.push({
        kind: "assistant",
        id: item.id,
        text,
        ...(phase === undefined ? {} : { phase }),
        ...(delivery === undefined ? {} : { delivery }),
      });
      if (phase !== "final_answer" && parseInlineOptionsMessage(text) === null) {
        said.add(item.id);
      }
      // Steps that followed it, which the server still holds back.
      if (item.ordinal < deferredThrough) entries.push({ kind: "work" });
    } else if (item.type === "user_message") {
      if (isSteer(item)) entries.push({ kind: "steer" });
    } else if (item.type === "user_input_request" && item.questionAnswer !== undefined) {
      entries.push({ kind: "question-answer" });
    } else if (!NOT_WORK.has(item.type) && !turnItemIsWorkspacePreparation(item)) {
      entries.push(turnItemFoldReplyEntry(item));
    }
  }
  const last = entries[findTerminalTurnFoldAssistantIndex(entries)];
  if (last?.kind === "assistant") said.delete(last.id);
  for (const id of selectRetainedTurnFoldAssistantIds(entries)) said.delete(id);
  return said;
}

/** The turns the window has something to open for, oldest first. */
export function botTurns(
  rows: ReadonlyArray<Row>,
  runs: ReadonlyArray<BotRun>,
): ReadonlyArray<BotTurn> {
  const shownRows = botWindowItems(rows);
  // The rule hands back changed copies of some rows, so what shows is matched by item.
  const shown = new Set<string>(shownRows.map(({ item }) => item.id));
  const live = runs.findLast(isWorkingRun)?.id;
  const runById = new Map<string, BotRun>(runs.map((run) => [run.id, run]));
  const byRun = new Map<string, Row[]>();
  for (const row of rows) {
    const { runId } = row.item;
    if (runId === null) continue;
    const own = byRun.get(runId);
    if (own === undefined) byRun.set(runId, [row]);
    else own.push(row);
  }
  const spoke = new Set<string>();
  for (const { item } of shownRows) {
    if (item.type !== "user_message" && item.runId !== null) spoke.add(item.runId);
  }
  return [...byRun].flatMap(([runId, own]) => {
    const isLive = runId === live;
    if (!isLive && !spoke.has(runId) && !own.some(({ item }) => asksUser(item))) return [];
    const onTheWay = isLive ? new Set<string>() : saidOnTheWay(own, shown);
    const run = runById.get(runId);
    const stopped =
      run?.status === "interrupted" ||
      run?.status === "cancelled" ||
      own.some(({ item }) => item.type === "run_interrupt_result");
    const parts: Array<{ after: string | undefined; continued: boolean; rows: Row[] }> = [
      { after: undefined, continued: false, rows: [] },
    ];
    for (const row of own) {
      const { item } = row;
      let part = parts.at(-1)!;
      if (item.type === "user_message") {
        if (!shown.has(item.id)) continue;
        // While it works there is one "Thinking", at the end.
        if (!isLive && isSteer(item) && part.rows.length > 0) {
          part = { after: undefined, continued: true, rows: [] };
          parts.push(part);
        }
        part.after = item.messageId;
      } else if (shown.has(item.id) || isStep(row, shown)) part.rows.push(row);
    }
    return parts.flatMap(({ after, continued, rows: inPart }): BotTurn[] => {
      const steps = new Set(inPart.filter((row) => isStep(row, shown)));
      const folded = new Set(
        inPart.flatMap(({ item }) =>
          item.type === "assistant_message" && onTheWay.has(item.id) ? [item.messageId] : [],
        ),
      );
      if (steps.size === 0 && folded.size === 0) return [];
      // As in other threads, the first part tells the time of the whole turn.
      const timed = continued ? inPart : own;
      const at = timed.map(({ item }) => DateTime.toEpochMillis(item.startedAt ?? item.updatedAt));
      const until = timed.map(({ item }) =>
        DateTime.toEpochMillis(item.completedAt ?? item.updatedAt),
      );
      const whole = continued ? undefined : run;
      const liveKey = `bot-turn:${runId}`;
      return [
        {
          runId,
          key: continued ? `${liveKey}:steer:${after}` : liveKey,
          liveKey,
          live: isLive,
          after,
          rows: inPart,
          steps,
          folded,
          deferred: [...steps].flatMap(({ item, sourceItemId }) =>
            item.deferredWork === undefined ? [] : [String(sourceItemId)],
          ),
          startedAt: whole?.startedAt ? DateTime.toEpochMillis(whole.startedAt) : at.reduce(least),
          endedAt: whole?.completedAt
            ? DateTime.toEpochMillis(whole.completedAt)
            : until.reduce(most),
          stopped,
          continued,
        },
      ];
    });
  });
}
const least = (left: number, right: number) => Math.min(left, right);
const most = (left: number, right: number) => Math.max(left, right);

export const botTurnLabel = (
  {
    continued,
    endedAt,
    startedAt,
    stopped,
  }: Pick<BotTurn, "continued" | "endedAt" | "startedAt" | "stopped">,
  resolve: M,
): string => {
  const duration = formatDuration(Math.max(0, endedAt - startedAt), resolve);
  if (continued) return resolve(msg`Continued for ${{ duration }}`);
  return stopped
    ? resolve(msg`You stopped after ${{ duration }}`)
    : resolve(msg`Worked for ${{ duration }}`);
};

/** What the user pressed: "Thinking" goes into one set of the apps', "Worked for" into the other. */
export interface BotDisclosures {
  readonly workGroups: ReadonlySet<string>;
  readonly runs: ReadonlySet<string>;
}

/** Whether the user has it open, and the key in `runs` that a press on "Worked for" turns over. */
export function turnDisclosure(
  { key, live, liveKey }: Pick<BotTurn, "key" | "live" | "liveKey">,
  { runs, workGroups }: BotDisclosures,
): { readonly open: boolean; readonly press: string } {
  const thought = workGroups.has(liveKey);
  if (live) return { open: thought, press: key };
  // Left open by "Thinking", it is closed by a key of its own: `key` in `runs` always means open,
  // which is what a jump to something in it adds.
  const closed = `${key}:closed`;
  return {
    open: runs.has(key) || (thought && !runs.has(closed)),
    press: thought && !runs.has(key) ? closed : key,
  };
}

/** What to add to `runs` to show a message that is folded now, by its id. */
export function foldedMessages(
  turns: ReadonlyArray<BotTurn>,
  disclosures: BotDisclosures,
): ReadonlyMap<string, string> {
  return new Map(
    turns.flatMap((turn) =>
      turnDisclosure(turn, disclosures).open
        ? []
        : [...turn.folded].map((messageId) => [messageId, turn.key] as const),
    ),
  );
}

/** The item or message an app's row draws. */
function drawnId(row: object): string {
  const { id, message, projectedItem, groupedEntries, activities } = row as {
    readonly id: string;
    readonly message?: { readonly id: string };
    readonly projectedItem?: Row;
    readonly groupedEntries?: ReadonlyArray<{ readonly id: string }>;
    readonly activities?: ReadonlyArray<{ readonly projectedItem: Row }>;
  };
  return (
    message?.id ??
    projectedItem?.item.id ??
    groupedEntries?.[0]?.id ??
    activities?.[0]?.projectedItem.item.id ??
    id.replace(/^(?:mcp-app|sent-message|html-render):/u, "")
  );
}

/**
 * The window's rows with each turn's thoughts and steps: where it thinks, and once it is over in one
 * row before its words, which opens to them and to what it said on the way, in order.
 */
export function withBotTurns<T extends { readonly id: string }>(
  rows: ReadonlyArray<T>,
  input: {
    readonly turns: ReadonlyArray<BotTurn>;
    readonly disclosures: BotDisclosures;
    readonly isThinking: (row: T) => boolean;
    /** The row it thinks in, made to open; null while words come in and an open one stays. */
    readonly thinking: (row: T | null, turn: BotTurn, open: boolean) => T;
    readonly fold: (turn: BotTurn, open: boolean, press: string) => T;
    /** Steps that follow each other; `part` tells them from the turn's others. */
    readonly steps: (turn: BotTurn, steps: ReadonlyArray<Row>, part: number) => ReadonlyArray<T>;
  },
): T[] {
  const live = input.turns.find((turn) => turn.live);
  const settled = input.turns.filter((turn) => !turn.live);
  const placeOf = new Map<string, { readonly turn: BotTurn; readonly at: number }>();
  for (const turn of settled) {
    for (const [at, row] of turn.rows.entries()) {
      if (turn.steps.has(row)) continue;
      const { item } = row;
      placeOf.set(item.id, { turn, at });
      // The phone names what a tool showed by where it comes from.
      placeOf.set(`${row.visibility}:${row.sourceThreadId}:${row.sourceItemId}`, { turn, at });
      if (item.type === "assistant_message") placeOf.set(item.messageId, { turn, at });
    }
  }
  const lastDrawn = new Map(rows.map((row, index) => [placeOf.get(drawnId(row))?.turn, index]));
  // It said nothing after the user's words, but asked something that is settled now, or was stopped.
  const silentAfter = new Map(
    settled.flatMap((turn) =>
      turn.after === undefined || lastDrawn.has(turn) ? [] : [[turn.after, turn] as const],
    ),
  );
  const result: T[] = [];
  // Another turn's row can lie between those of a turn, such as what the user said meanwhile.
  const begun = new Map<BotTurn, { readonly open: boolean; next: number }>();
  const begin = (turn: BotTurn) => {
    const known = begun.get(turn);
    if (known !== undefined) return known;
    const { open, press } = turnDisclosure(turn, input.disclosures);
    result.push(input.fold(turn, open, press));
    const state = { open, next: 0 };
    begun.set(turn, state);
    return state;
  };
  const stepsUntil = (turn: BotTurn, end: number) => {
    const state = begin(turn);
    if (!state.open || end <= state.next) return;
    const steps = turn.rows.slice(state.next, end).filter((row) => turn.steps.has(row));
    if (steps.length > 0) result.push(...input.steps(turn, steps, state.next));
    state.next = end;
  };
  let thinks = false;
  const think = (row: T | null, turn: BotTurn) => {
    thinks = true;
    const { open } = turnDisclosure(turn, input.disclosures);
    result.push(input.thinking(row, turn, open));
    if (open) result.push(...input.steps(turn, [...turn.steps], 0));
  };
  for (const [index, row] of rows.entries()) {
    if (input.isThinking(row)) {
      if (live === undefined) result.push(row);
      else think(row, live);
      continue;
    }
    const id = drawnId(row);
    const place = placeOf.get(id);
    if (place !== undefined) stepsUntil(place.turn, place.at);
    if (place === undefined || !place.turn.folded.has(id) || begin(place.turn).open) {
      result.push(row);
    }
    if (place !== undefined && lastDrawn.get(place.turn) === index) {
      stepsUntil(place.turn, Infinity);
    }
    const silent = silentAfter.get(id);
    if (silent !== undefined) stepsUntil(silent, Infinity);
  }
  if (live !== undefined && !thinks && turnDisclosure(live, input.disclosures).open) {
    think(null, live);
  }
  return result;
}
