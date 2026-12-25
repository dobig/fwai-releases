// fwai: what Focus's list shows, from the logic layer's decisions: the project filter, answered
// requests taken out at once, project chips and the parts of an approval group's card.
import type {
  FocusApprovalCard,
  FocusDecision,
} from "@t3tools/client-runtime/fwai/focus/focusDecisions";
import type {
  FocusApprovalGroup,
  FocusThreadAccess,
} from "@t3tools/client-runtime/fwai/focus/focusApprovals";
import type { FocusAttention, FocusTask } from "@t3tools/client-runtime/fwai/focus/focusClassify";
import type { FocusProjectTarget } from "@t3tools/client-runtime/fwai/focus/focusTarget";
import {
  type ActiveTurnComposerAction,
  type ComposerDispatchMode,
  resolveComposerDispatchMode,
} from "@t3tools/client-runtime/state/composer-dispatch";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import {
  threadRuntimeIsActive,
  type ThreadStructureRuntime,
} from "@t3tools/client-runtime/state/shell";
import type {
  ThreadPendingUserInput,
  ThreadUserInputQuestion,
} from "@t3tools/client-runtime/state/thread-requests";
import type { EnvironmentId, ProjectId, ScopedThreadRef } from "@t3tools/contracts";

export interface FocusProjectFilter {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
}

export const focusProjectKey = (ref: FocusProjectFilter) =>
  JSON.stringify([ref.environmentId, ref.projectId]);

/** One request of one thread, the unit an answer removes. */
export const focusRequestKey = (ref: ScopedThreadRef, requestId: string) =>
  JSON.stringify([threadKey(ref), requestId]);

const taskProjectKey = (task: FocusTask) =>
  focusProjectKey({ environmentId: task.ref.environmentId, projectId: task.projectId });

/** The attention item behind a decision that is not a group. */
function decisionAttention(
  decision: Exclude<FocusDecision, { kind: "approvalGroup" }>,
): FocusAttention {
  return decision.kind === "approval" ? decision.card.attention : decision.attention;
}

function inScope(task: FocusTask, filter: FocusProjectFilter | null) {
  return filter === null || taskProjectKey(task) === focusProjectKey(filter);
}

/**
 * The decisions to show: the filter's project only, without requests answered from this screen.
 * A group keeps only its entries in scope; one left empty is dropped.
 */
export function scopeFocusDecisions(
  decisions: ReadonlyArray<FocusDecision>,
  filter: FocusProjectFilter | null,
  answered: ReadonlySet<string>,
): ReadonlyArray<FocusDecision> {
  return decisions.flatMap((decision): ReadonlyArray<FocusDecision> => {
    if (decision.kind === "approvalGroup") {
      const entries = decision.group.entries.filter(
        (entry) =>
          inScope(entry.attention.task, filter) &&
          !answered.has(focusRequestKey(entry.ref, entry.approval.requestId)),
      );
      if (entries.length === 0) return [];
      return entries.length === decision.group.entries.length
        ? [decision]
        : [{ ...decision, group: { ...decision.group, entries } }];
    }
    if (!inScope(decisionAttention(decision).task, filter)) return [];
    if (decision.kind === "approval") {
      const { card } = decision;
      return answered.has(focusRequestKey(card.ref, card.approval.requestId)) ? [] : [decision];
    }
    if (decision.kind === "question") {
      const answeredHere = answered.has(
        focusRequestKey(decision.attention.asker, decision.userInput.requestId),
      );
      return answeredHere ? [] : [decision];
    }
    return [decision];
  });
}

export interface FocusProjectChip extends FocusProjectFilter {
  readonly key: string;
  readonly title: string;
  readonly environmentName: string | null;
  /** Tasks in the project that wait on the user. */
  readonly count: number;
}

/** Projects with something pending, longest wait first, each with its count of waiting tasks. */
export function focusProjectChips(
  attention: ReadonlyArray<FocusAttention>,
  targets: ReadonlyArray<FocusProjectTarget>,
): ReadonlyArray<FocusProjectChip> {
  const byKey = new Map(targets.map((target) => [focusProjectKey(target), target]));
  const tasks = new Map<string, Set<string>>();
  for (const item of attention) {
    const key = taskProjectKey(item.task);
    const set = tasks.get(key) ?? new Set();
    set.add(item.task.key);
    tasks.set(key, set);
  }
  return [...tasks].flatMap(([key, set]) => {
    const target = byKey.get(key);
    return target === undefined
      ? []
      : [
          {
            key,
            environmentId: target.environmentId,
            projectId: target.projectId,
            title: target.title,
            environmentName: target.environmentName,
            count: set.size,
          },
        ];
  });
}

export type FocusGroupLabel =
  | { readonly kind: "command"; readonly text: string }
  | { readonly kind: "file-read" | "file-change" | "other" };

/** What a group's commands share: the program, subcommand and flags of its signature. */
export function focusGroupLabel(group: FocusApprovalGroup<FocusApprovalCard>): FocusGroupLabel {
  if (group.requestKind === "file-read" || group.requestKind === "file-change") {
    return { kind: group.requestKind };
  }
  if (group.requestKind !== "command") return { kind: "other" };
  const signature = group.key.replace(/^command:sig:/, "");
  try {
    const [program, subcommand, flags] = JSON.parse(signature) as [string, string[], string[]];
    return { kind: "command", text: [program, ...subcommand, ...flags].join(" ") };
  } catch {
    return { kind: "command", text: group.entries[0]?.approval.detail?.trim() ?? "" };
  }
}

/** The group's distinct commands or paths, in order, as the card lists them. */
export function focusGroupDetails(group: FocusApprovalGroup<FocusApprovalCard>) {
  return [...new Set(group.entries.map((entry) => entry.approval.detail?.trim() ?? ""))].filter(
    (detail) => detail.length > 0,
  );
}

/**
 * What a folded group card shows under its title. A lone command the title already spells out is
 * not listed again; the title then wraps, so the whole command stays visible.
 */
export function focusGroupPreview(group: FocusApprovalGroup<FocusApprovalCard>, title: string) {
  const details = focusGroupDetails(group).filter((detail) => detail !== title);
  return { details, wrapTitle: details.length === 0 };
}

/** The entries of `groups` still ticked: what "Allow all" answers. */
export function focusIncludedEntries(
  groups: ReadonlyArray<FocusApprovalGroup<FocusApprovalCard>>,
  excluded: ReadonlySet<string>,
): ReadonlyArray<FocusApprovalCard> {
  return groups.flatMap((group) =>
    group.entries.filter(
      (entry) => !excluded.has(focusRequestKey(entry.ref, entry.approval.requestId)),
    ),
  );
}

/** Tasks a group asks for, counted once each. */
export function focusGroupTaskCount(group: FocusApprovalGroup<FocusApprovalCard>) {
  return new Set(group.entries.map((entry) => entry.attention.task.key)).size;
}

/** Distinct commands a group card lists before "+N". */
export const FOCUS_GROUP_PREVIEW = 3;

const FOCUS_DIRECT_CHOICE_LIMIT = 4;

/**
 * The one question Focus answers in place: a single question, one choice of at most four, no free
 * text, still answerable live. Anything else is answered in the thread.
 */
export function focusDirectChoice(
  userInput: ThreadPendingUserInput,
): ThreadUserInputQuestion | null {
  if (userInput.responseCapability !== "live" || userInput.questions.length !== 1) return null;
  const question = userInput.questions[0]!;
  return !question.multiSelect &&
    question.allowCustomAnswer === false &&
    question.options.length > 0 &&
    question.options.length <= FOCUS_DIRECT_CHOICE_LIMIT
    ? question
    : null;
}

/** This session may send the task a message (`ChildThreadApprovals`' rule for its composer). */
export function focusCanMessage(access: FocusThreadAccess): boolean {
  return access.canOperate && (access.capabilities === null || access.capabilities.sendMessages);
}

/**
 * This session may settle the task or start one beside it. A shared environment's sessions hold
 * the operate scope too, but the owner alone manages its threads (`ThreadAccessPolicy`).
 */
export function focusCanManage(access: FocusThreadAccess): boolean {
  return access.canOperate && !access.sharedEnvironment;
}

/**
 * How a message to a task goes out, as the thread composer sends it: queued while its run is
 * still being set up, by the user's follow-up choice while it runs, and plainly when idle.
 */
export function focusDispatchMode(
  runtime: ThreadStructureRuntime | null | undefined,
  followUp: ActiveTurnComposerAction,
): Exclude<ComposerDispatchMode, "auto"> | null {
  if (runtime?.status === "preparing" || runtime?.status === "starting") return "queue";
  const mode = resolveComposerDispatchMode({
    running: threadRuntimeIsActive(runtime),
    alternateModifier: false,
    activeTurnDefault: followUp,
  });
  return mode === "auto" ? null : mode;
}
