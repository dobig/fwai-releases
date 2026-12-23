// fwai: which approvals Focus answers in a batch. Every rule below must hold; any approval
// that fails one, or that this code does not recognize, is shown on its own card.
import type {
  ProviderApprovalDecision,
  ProviderApprovalOption,
  ProviderRequestKind,
  ScopedThreadRef,
} from "@t3tools/contracts";

import { approvalAccess, type ThreadCapabilities } from "../../sharing/sharedThreads.ts";
import { fwaiLocalExecApprovalAccess, fwaiLocalExecutionIdOf } from "../../state/fwaiLocalExec.ts";
import type { ThreadPendingApproval } from "../../state/threadRequests.ts";
import { focusCommandSignature } from "./focusCommandSignature.ts";

/** What clients offer when a provider sends no options (`PendingApprovalCard`). */
const FALLBACK_DECISIONS: ReadonlyArray<ProviderApprovalDecision> = [
  "accept",
  "acceptForSession",
  "decline",
];

const ROUTINE_KINDS: ReadonlySet<ProviderRequestKind> = new Set([
  "command",
  "file-read",
  "file-change",
]);

/** The approval's options as a card offers them, with the client's fallback when it has none. */
function focusApprovalOptions(
  approval: Pick<ThreadPendingApproval, "options">,
): ReadonlyArray<Pick<ProviderApprovalOption, "decision" | "warning">> {
  return approval.options ?? FALLBACK_DECISIONS.map((decision) => ({ decision }));
}

export interface FocusApprovalAccess {
  /** The current account may answer it (`useFwaiApprovalAccess`'s `canRespond`). */
  readonly canRespond: boolean;
  /** Its environment was shared to this account by someone else (`isSharedEnvironmentAtom`). */
  readonly sharedEnvironment: boolean;
}

/** What `ChildThreadApprovals` reads to decide whether this session answers a thread's approvals. */
export interface FocusThreadAccess {
  /**
   * The session holds the environment's operate scope (`ChildThreadApprovals`' `canOperate`),
   * never a value derived from the thread or its share.
   */
  readonly canOperate: boolean;
  /** The thread's share capabilities, or null for a thread that is not shared. */
  readonly capabilities: Pick<
    ThreadCapabilities,
    "sendMessages" | "answerApprovals" | "answerQuestions"
  > | null;
  /** This device may decide commands run on the owner's computer (`fwaiLocalExec.decide`). */
  readonly canDecideLocal: boolean;
  readonly sharedEnvironment: boolean;
}

/** `useFwaiApprovalAccess` without React, for one request of a thread. */
export function focusApprovalAccess(
  thread: FocusThreadAccess,
  requestId: string,
): FocusApprovalAccess {
  const { canOperate, capabilities, canDecideLocal, sharedEnvironment } = thread;
  const canRespond =
    fwaiLocalExecutionIdOf(requestId) !== null
      ? fwaiLocalExecApprovalAccess({ canOperate, canDecide: canDecideLocal, sharedEnvironment })
          .canRespond
      : capabilities === null
        ? canOperate
        : approvalAccess({ canOperate, capabilities }).canRespond;
  return { canRespond, sharedEnvironment };
}

/** Whether this session may answer a thread's question or user-only card. */
export function focusQuestionAccess(access: FocusThreadAccess): boolean {
  const { canOperate, capabilities } = access;
  return (
    canOperate &&
    (capabilities === null || (capabilities.sendMessages && capabilities.answerQuestions))
  );
}

export function isRoutineFocusApproval(
  approval: ThreadPendingApproval,
  access: FocusApprovalAccess,
): boolean {
  if (approval.responseCapability !== "live") return false;
  if (!ROUTINE_KINDS.has(approval.requestKind)) return false;
  // A command the card cannot show is one the user cannot judge.
  if (approval.requestKind === "command" && !approval.detail?.trim()) return false;
  const options = focusApprovalOptions(approval);
  if (!options.some((option) => option.decision === "accept")) return false;
  if (options.some((option) => option.warning !== undefined)) return false;
  if (
    approval.fullAccessOverride !== undefined ||
    approval.pushHooks !== undefined ||
    approval.requestedByAccountId !== undefined
  ) {
    return false;
  }
  if (fwaiLocalExecutionIdOf(approval.requestId) !== null) return false;
  return access.canRespond && !access.sharedEnvironment;
}

/** Whether "allow for this session" may be sent: offered, and without a warning. */
export function focusApprovalAllowsSession(approval: ThreadPendingApproval): boolean {
  return focusApprovalOptions(approval).some(
    (option) => option.decision === "acceptForSession" && option.warning === undefined,
  );
}

/** Routine approvals with the same key are answered together. */
function focusApprovalGroupKey(
  approval: Pick<ThreadPendingApproval, "requestKind" | "detail">,
): string {
  if (approval.requestKind !== "command") return `kind:${approval.requestKind}`;
  return `command:${focusCommandSignature(approval.detail!)}`;
}

export interface FocusApprovalEntry {
  /** The thread that asks: the task itself or one of its subagents or delegated tasks. */
  readonly ref: ScopedThreadRef;
  readonly approval: ThreadPendingApproval;
  readonly access: FocusApprovalAccess;
}

/**
 * Approvals answered with one tap. Their commands may differ in arguments (`rm -rf ./build` and
 * `rm -rf ~/` share a key), so a card must show every entry's `approval.detail` in full
 * before it offers the tap.
 */
export interface FocusApprovalGroup<Entry extends FocusApprovalEntry = FocusApprovalEntry> {
  readonly key: string;
  readonly requestKind: ProviderRequestKind;
  readonly entries: ReadonlyArray<Entry>;
  /** Every entry offers a session allow without a warning. */
  readonly allowsSession: boolean;
}

export interface FocusApprovalSplit<Entry extends FocusApprovalEntry> {
  readonly groups: ReadonlyArray<FocusApprovalGroup<Entry>>;
  readonly singles: ReadonlyArray<Entry>;
}

/** Routine approvals by group key, in first-seen order, and every other approval on its own. */
export function groupFocusApprovals<Entry extends FocusApprovalEntry>(
  entries: ReadonlyArray<Entry>,
): FocusApprovalSplit<Entry> {
  const groups = new Map<string, Entry[]>();
  const singles: Entry[] = [];
  for (const entry of entries) {
    if (!isRoutineFocusApproval(entry.approval, entry.access)) {
      singles.push(entry);
      continue;
    }
    const key = focusApprovalGroupKey(entry.approval);
    const group = groups.get(key);
    if (group) group.push(entry);
    else groups.set(key, [entry]);
  }
  return {
    groups: Array.from(groups, ([key, grouped]) => ({
      key,
      requestKind: grouped[0]!.approval.requestKind,
      entries: grouped,
      allowsSession: grouped.every((entry) => focusApprovalAllowsSession(entry.approval)),
    })),
    singles,
  };
}
