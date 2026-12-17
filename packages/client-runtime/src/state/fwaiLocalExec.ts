// fwai: `run_on_local` in a cloud environment's thread. The agent's call reads as an ordinary
// command row, and its approval as an ordinary command approval; what they show comes from the
// cloud's card for the execution, so a phone can read it after the computer is gone.
import {
  type EnvironmentId,
  type FwaiLocalExecCard,
  type FwaiLocalExecCardEvent,
  type FwaiLocalExecFailure,
  type FwaiLocalExecSyncWarning,
  type FwaiLocalExecutionId,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2TurnItem,
  RuntimeRequestId,
  type ThreadId,
  type TurnItemId,
  WS_METHODS,
} from "@t3tools/contracts";
import {
  appendTerminalOutput,
  EMPTY_TERMINAL_OUTPUT,
  type TerminalOutputState,
} from "@t3tools/shared/terminalOutput";
import { mSource, msg, type M } from "gt-i18n";
import * as Stream from "effect/Stream";
import { AsyncResult, Atom } from "effect/reactivity";

import type * as EnvironmentRegistry from "../connection/registry.ts";
import type { CommandOutputView } from "./commandOutput.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";
import { type FwaiEnvironmentLabelLookup, fwaiLocalDeviceName } from "./fwaiLocalTarget.ts";
import type { ThreadPendingApproval } from "./threadRequests.ts";

const byCreatedAt = (left: FwaiLocalExecCard, right: FwaiLocalExecCard) =>
  left.createdAt.localeCompare(right.createdAt);

/** The thread's cards, oldest first, after one event of `fwai.localExec.cards.subscribe`. */
export function applyFwaiLocalExecCardEvent(
  cards: ReadonlyArray<FwaiLocalExecCard>,
  event: FwaiLocalExecCardEvent,
): ReadonlyArray<FwaiLocalExecCard> {
  if (event.type === "snapshot") return [...event.cards].sort(byCreatedAt);
  const index = cards.findIndex((card) => card.executionId === event.card.executionId);
  if (index === -1) return [...cards, event.card].sort(byCreatedAt);
  return cards.with(index, event.card);
}

/** Read from the end of a finished command's log when its row opens; normal rows keep a tail too. */
const LOG_TAIL_BYTES = 256 * 1024;

const STARTING: CommandOutputView = { output: EMPTY_TERMINAL_OUTPUT, running: true };

const terminalText = (text: string, truncated: boolean): TerminalOutputState =>
  appendTerminalOutput({ ...EMPTY_TERMINAL_OUTPUT, truncated }, text);

export function createFwaiLocalExecAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, E>,
) {
  /**
   * A thread's cards. Every (re)subscription, after a reload, a reconnect or a phone coming back
   * from the background, starts with the cloud's snapshot of them, pending approvals included,
   * read after the server starts following changes, so nothing falls between the two.
   */
  const cards = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:fwai-local-exec:cards",
    tag: WS_METHODS.localExecCardsSubscribe,
    transform: (stream) =>
      Stream.suspend(() => {
        let current: ReadonlyArray<FwaiLocalExecCard> = [];
        return stream.pipe(
          Stream.map((event) => {
            current = applyFwaiLocalExecCardEvent(current, event);
            return current;
          }),
        );
      }),
  });
  const logTail = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:fwai-local-exec:log-tail",
    tag: WS_METHODS.localExecReadLog,
  });
  const commandOutputFamily = Atom.family((key: string) => {
    const target = JSON.parse(key) as FwaiLocalExecOutputTarget;
    return Atom.make((get): AsyncResult.AsyncResult<CommandOutputView, unknown> => {
      const result = get(
        cards({ environmentId: target.environmentId, input: { threadId: target.threadId } }),
      );
      if (!AsyncResult.isSuccess(result)) return AsyncResult.map(result, () => STARTING);
      const card = result.value.find((entry) => entry.executionId === target.executionId);
      if (card === undefined) return AsyncResult.success(STARTING);
      const notes = target.notes.map((note) => `\n${note}`).join("");
      if (isFwaiLocalExecUnfinished(card)) {
        return AsyncResult.success({
          output: terminalText(card.outputTail, card.truncated),
          running: true,
        });
      }
      if (card.log === null || card.log.bytes <= card.outputTail.length) {
        return AsyncResult.success({
          output: terminalText(card.outputTail + notes, card.truncated),
          running: false,
        });
      }
      const offset = Math.max(0, card.log.bytes - LOG_TAIL_BYTES);
      const tail = get(
        logTail({
          environmentId: target.environmentId,
          input: { executionId: card.executionId, offset, limitBytes: LOG_TAIL_BYTES },
        }),
      );
      return AsyncResult.map(tail, (chunk) => ({
        output: terminalText(chunk.data + notes, offset > 0),
        running: false,
      }));
    });
  });
  return {
    cards,
    /**
     * A local command row's output when it opens: the card's tail while it runs, then the end of
     * its log, read from the cloud only now. `notes` are the row's localized failure and sync lines.
     */
    commandOutput: (target: FwaiLocalExecOutputTarget) =>
      commandOutputFamily(JSON.stringify(target)),
    decide: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:fwai-local-exec:decide",
      tag: WS_METHODS.localExecDecide,
    }),
    setLocalExecEnabled: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:fwai-local-exec:set-enabled",
      tag: WS_METHODS.localDeviceSetEnabled,
    }),
    auditList: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:fwai-local-exec:audit-list",
      tag: WS_METHODS.localDeviceAuditList,
    }),
  };
}

export interface FwaiLocalExecOutputTarget {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly executionId: FwaiLocalExecutionId;
  readonly notes: ReadonlyArray<string>;
}

function isFwaiLocalExecUnfinished(card: FwaiLocalExecCard): boolean {
  return (
    card.status === "awaiting-approval" || card.status === "syncing" || card.status === "running"
  );
}

// The timeline: an agent's `run_on_local` call, paired with its card.

type DynamicToolItem = Extract<OrchestrationV2TurnItem, { readonly type: "dynamic_tool" }>;

/** `run_on_local` under any provider's naming, e.g. `mcp__fwai-code__run_on_local`. */
export function isFwaiRunOnLocalToolName(toolName: string | null | undefined): boolean {
  return toolName != null && /(?:^|[^a-z0-9])run_on_local$/i.test(toolName.trim());
}

function runOnLocalInput(input: unknown): { command: string; cwd: string | null } | null {
  let value = input;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (typeof value !== "object" || value === null) return null;
  const { command, cwd } = value as { readonly command?: unknown; readonly cwd?: unknown };
  if (typeof command !== "string") return null;
  return { command, cwd: typeof cwd === "string" ? cwd : null };
}

const callKey = (runId: string | null, command: string, cwd: string | null) =>
  JSON.stringify([runId ?? "", command, cwd ?? ""]);

/** The last pairing per cards array, kept while new rows pair the same way. */
const lastLinks = new WeakMap<
  ReadonlyArray<FwaiLocalExecCard>,
  ReadonlyMap<TurnItemId, FwaiLocalExecCard>
>();

const sameLinks = (
  left: ReadonlyMap<TurnItemId, FwaiLocalExecCard>,
  right: ReadonlyMap<TurnItemId, FwaiLocalExecCard>,
) => left.size === right.size && [...left].every(([itemId, card]) => right.get(itemId) === card);

const linksCache = new WeakMap<
  ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
  WeakMap<ReadonlyArray<FwaiLocalExecCard>, ReadonlyMap<TurnItemId, FwaiLocalExecCard>>
>();

/**
 * Each `run_on_local` call in the thread's rows and the card it made. The call does not know its
 * execution id while it runs, so calls and cards with the same run, command and folder pair up in
 * order.
 */
export function linkFwaiLocalExecItems(
  rows: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
  cards: ReadonlyArray<FwaiLocalExecCard>,
): ReadonlyMap<TurnItemId, FwaiLocalExecCard> {
  const cached = linksCache.get(rows)?.get(cards);
  if (cached !== undefined) return cached;
  let links: ReadonlyMap<TurnItemId, FwaiLocalExecCard> = new Map();
  if (cards.length > 0) {
    const paired = new Map<TurnItemId, FwaiLocalExecCard>();
    const queues = new Map<string, FwaiLocalExecCard[]>();
    for (const card of cards) {
      const key = callKey(card.runId, card.command, card.cwd);
      const queue = queues.get(key);
      if (queue) queue.push(card);
      else queues.set(key, [card]);
    }
    for (const row of rows) {
      const { item } = row;
      if (item.type !== "dynamic_tool" || row.visibility !== "local") continue;
      if (!isFwaiRunOnLocalToolName(item.toolName)) continue;
      const input = runOnLocalInput(item.input);
      if (input === null) continue;
      const card = queues.get(callKey(item.runId, input.command, input.cwd))?.shift();
      if (card !== undefined) paired.set(item.id, card);
    }
    // Rows change with every streamed delta; an unchanged pairing keeps its identity.
    const last = lastLinks.get(cards);
    links = last !== undefined && sameLinks(last, paired) ? last : paired;
    lastLinks.set(cards, links);
  }
  const byCards = linksCache.get(rows) ?? new WeakMap();
  byCards.set(cards, links);
  linksCache.set(rows, byCards);
  return links;
}

const REQUEST_ID_PREFIX = "fwai-local-exec:";

/** The approval id a local command's approval goes by in the timeline. */
export function fwaiLocalExecRequestId(executionId: FwaiLocalExecutionId): RuntimeRequestId {
  return RuntimeRequestId.make(`${REQUEST_ID_PREFIX}${executionId}`);
}

export function fwaiLocalExecutionIdOf(requestId: string): FwaiLocalExecutionId | null {
  return requestId.startsWith(REQUEST_ID_PREFIX)
    ? (requestId.slice(REQUEST_ID_PREFIX.length) as FwaiLocalExecutionId)
    : null;
}

function itemBase(item: DynamicToolItem) {
  const {
    type: _type,
    toolName: _toolName,
    viewedImagePath: _viewedImagePath,
    input: _input,
    output: _output,
    outputOmitted: _outputOmitted,
    toolNonExecutionKind: _kind,
    toolSurface: _surface,
    toolIcon: _icon,
    toolSource: _source,
    ...base
  } = item;
  return { ...base, title: null };
}

/** The call as the row it reads as: a command approval while it waits, then a command. */
function fwaiLocalExecTurnItem(
  item: DynamicToolItem,
  card: FwaiLocalExecCard,
  resolve: M = mSource,
): OrchestrationV2TurnItem {
  const base = itemBase(item);
  if (card.status === "awaiting-approval") {
    return {
      ...base,
      type: "approval_request",
      status: "waiting",
      requestId: fwaiLocalExecRequestId(card.executionId),
      requestKind: "command",
      prompt: card.command,
    };
  }
  const output = [card.outputTail, ...fwaiLocalExecNotes(card, resolve)]
    .filter((part) => part.length > 0)
    .join("\n");
  const failed = card.status === "failed";
  const declined = card.failure?.code === "denied";
  const stopped = card.failure?.code === "aborted";
  return {
    ...base,
    type: "command_execution",
    status:
      card.status === "succeeded"
        ? "completed"
        : !failed
          ? "running"
          : declined || stopped
            ? "cancelled"
            : "failed",
    ...(declined ? { toolNonExecutionKind: "declined" } : {}),
    input: card.command,
    ...(output.length > 0 ? { output } : {}),
    ...(card.exitCode !== null ? { exitCode: card.exitCode } : {}),
    ...(failed && !declined && !stopped ? { outputIndicatesFailure: true } : {}),
  };
}

const itemsCache = new WeakMap<
  ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
  {
    readonly cards: ReadonlyArray<FwaiLocalExecCard>;
    readonly resolve: M;
    readonly rows: ReadonlyArray<OrchestrationV2ProjectedTurnItem>;
  }
>();

/** The rows with each `run_on_local` call read as its command; the same array when there are none. */
export function applyFwaiLocalExecTurnItems(
  rows: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
  cards: ReadonlyArray<FwaiLocalExecCard>,
  resolve: M = mSource,
): ReadonlyArray<OrchestrationV2ProjectedTurnItem> {
  const links = linkFwaiLocalExecItems(rows, cards);
  if (links.size === 0) return rows;
  const cached = itemsCache.get(rows);
  if (cached?.cards === cards && cached.resolve === resolve) return cached.rows;
  const next = rows.map((row) => {
    const card = links.get(row.item.id);
    return card === undefined || row.item.type !== "dynamic_tool"
      ? row
      : { ...row, item: fwaiLocalExecTurnItem(row.item, card, resolve) };
  });
  itemsCache.set(rows, { cards, resolve, rows: next });
  return next;
}

/** A waiting command as an ordinary command approval; answered with `fwai.localExec.decide`. */
export function fwaiLocalExecPendingApproval(
  card: FwaiLocalExecCard,
  resolve: M = mSource,
  environmentLabel?: FwaiEnvironmentLabelLookup,
): ThreadPendingApproval {
  const folder = card.resolvedCwd ?? card.cwd;
  const device = fwaiLocalDeviceName(card.device, environmentLabel);
  const where = folder
    ? resolve(msg`Runs on ${{ device }} in ${{ folder }}.`)
    : resolve(msg`Runs on ${{ device }}.`);
  return {
    requestId: fwaiLocalExecRequestId(card.executionId),
    requestKind: "command",
    createdAt: card.createdAt,
    detail: card.command,
    reason: card.unsynced ? `${where} ${resolve(FWAI_LOCAL_EXEC_COPY.unsynced)}` : where,
    options: [
      { decision: "decline", label: resolve(FWAI_LOCAL_EXEC_COPY.deny) },
      { decision: "accept", label: resolve(FWAI_LOCAL_EXEC_COPY.approve) },
    ],
    responseCapability: "live",
  };
}

/**
 * Who answers a local command's approval: only the owner, whatever a collaborator's share lets
 * them answer of the agent's own approvals.
 */
export function fwaiLocalExecApprovalAccess(input: {
  readonly canOperate: boolean;
  readonly canDecide: boolean;
  readonly sharedEnvironment: boolean;
}): { readonly canRespond: boolean; readonly waitingForOwner: boolean } {
  const owner = input.canOperate && input.canDecide && !input.sharedEnvironment;
  return { canRespond: owner, waitingForOwner: !owner };
}

/** What a finished command's output does not say itself: why it failed, and what sync found. */
export function fwaiLocalExecNotes(card: FwaiLocalExecCard, resolve: M = mSource): string[] {
  const notes: string[] = [];
  if (card.failure !== null) {
    const reason = fwaiLocalExecFailureText(card.failure, resolve);
    notes.push(card.failure.message ? `${reason} ${card.failure.message}` : reason);
  }
  for (const warning of card.syncWarnings) {
    notes.push(fwaiLocalExecSyncWarningText(warning, resolve));
  }
  return notes;
}

const FWAI_LOCAL_EXEC_COPY = {
  unsynced: msg("This computer does not sync this project."),
  approve: msg({ context: "verb, lets a command run on the user's computer" })`Approve`,
  deny: msg({ context: "verb, refuses to let a command run" })`Decline`,
} as const;

export const fwaiLocalExecCopy = {
  /** The small mark on a local command's row. */
  onDevice: (name: string, resolve: M = mSource) => resolve(msg`On ${{ name }}`),
};

/** What went wrong, in the reader's language; the server's own message follows it as detail. */
export function fwaiLocalExecFailureText(
  failure: FwaiLocalExecFailure,
  resolve: M = mSource,
): string {
  switch (failure.code) {
    case "offline":
      return resolve(msg("The computer was offline."));
    case "disabled_on_device":
      return resolve(msg("Running cloud commands is turned off on that computer."));
    case "no_target":
      return resolve(msg("No computer was chosen to run it."));
    case "unsupported_platform":
      return resolve(msg("That computer cannot run commands yet."));
    case "not_owner":
      return resolve(msg("Only the owner can run commands on their computer."));
    case "denied":
      return resolve(msg("The command was declined."));
    case "timeout":
      return failure.reason === "approval-expired"
        ? resolve(msg("No one approved it in time."))
        : resolve(msg("The command ran out of time."));
    case "aborted":
      return failure.reason === "user-aborted"
        ? resolve(msg("The command was stopped."))
        : resolve(msg("The command stopped when its turn ended."));
    case "sync_barrier_failed":
      return resolve(msg("Syncing the project around the command failed."));
    case "spawn_failed":
      return resolve(msg("The command could not start."));
  }
}

function fwaiLocalExecSyncWarningText(
  warning: FwaiLocalExecSyncWarning,
  resolve: M = mSource,
): string {
  switch (warning.type) {
    case "conflicts": {
      const count = warning.conflicts.length;
      return warning.phase === "before"
        ? resolve(msg`Sync conflicts before the command: ${{ count }}`)
        : resolve(msg`Sync conflicts after the command: ${{ count }}`);
    }
    case "deletions-held":
      return resolve(
        msg("The command deleted many files, so sync is paused until you review them."),
      );
    case "problems": {
      const count = warning.problems.length;
      return resolve(msg`Sync problems: ${{ count }}`);
    }
  }
}
