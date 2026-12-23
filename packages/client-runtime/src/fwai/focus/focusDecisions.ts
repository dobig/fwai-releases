// fwai: Focus's cards. Request details cost a full thread subscription each, so only the
// longest-waiting askers are expanded; the rest stay summary cards until a slot frees up.
import type { ScopedThreadRef } from "@t3tools/contracts";

import { threadKey } from "../../state/entities.ts";
import type {
  PendingThreadRequests,
  ThreadPendingApproval,
  ThreadPendingUserInput,
} from "../../state/threadRequests.ts";
import {
  focusApprovalAccess,
  focusQuestionAccess,
  groupFocusApprovals,
  type FocusApprovalEntry,
  type FocusApprovalGroup,
  type FocusThreadAccess,
} from "./focusApprovals.ts";
import type { FocusAttention } from "./focusClassify.ts";

/** Threads whose request details Focus reads at once. */
export const FOCUS_DETAIL_LIMIT = 12;

function needsDetail(item: FocusAttention): boolean {
  return (
    item.request !== null &&
    (item.reason === "approval" || item.reason === "question" || item.reason === "asyncQuestion")
  );
}

export interface FocusDetailSelection {
  /** Askers to read details for, longest wait first. */
  readonly expanded: ReadonlyArray<ScopedThreadRef>;
  /** Askers left as summary cards. */
  readonly collapsedCount: number;
}

/** `attention` must be oldest first, as `classifyFocus` returns it. */
export function selectFocusDetailThreads(
  attention: ReadonlyArray<FocusAttention>,
  limit = FOCUS_DETAIL_LIMIT,
): FocusDetailSelection {
  const askers = new Map<string, ScopedThreadRef>();
  for (const item of attention) {
    if (needsDetail(item)) askers.set(threadKey(item.asker), item.asker);
  }
  const all = [...askers.values()];
  return { expanded: all.slice(0, limit), collapsedCount: Math.max(0, all.length - limit) };
}

export interface FocusApprovalCard extends FocusApprovalEntry {
  /** The shell's item that expanded this asker; it may name another of the asker's requests. */
  readonly attention: FocusAttention;
}

export type FocusDecision =
  | {
      readonly kind: "approvalGroup";
      readonly key: string;
      readonly since: number;
      readonly counted: true;
      readonly group: FocusApprovalGroup<FocusApprovalCard>;
    }
  | {
      readonly kind: "approval";
      readonly key: string;
      readonly since: number;
      readonly counted: boolean;
      readonly card: FocusApprovalCard;
    }
  | {
      readonly kind: "question";
      readonly key: string;
      readonly since: number;
      readonly counted: boolean;
      readonly attention: FocusAttention;
      readonly userInput: ThreadPendingUserInput;
    }
  | {
      /** A request whose details are not read: its title and kind only. */
      readonly kind: "summary";
      readonly key: string;
      readonly since: number;
      readonly counted: boolean;
      readonly attention: FocusAttention;
    }
  | {
      /**
       * Anything answered in the thread itself: a plan, a sign-in, a failure, a stuck run, or a
       * request its loaded details have no card for.
       */
      readonly kind: "task";
      readonly key: string;
      readonly since: number;
      readonly counted: boolean;
      readonly attention: FocusAttention;
    };

export interface FocusDecisionInput {
  readonly attention: ReadonlyArray<FocusAttention>;
  /** Details of the expanded askers; null or absent while not read. */
  readonly details: (asker: ScopedThreadRef) => PendingThreadRequests | null | undefined;
  readonly access: (thread: ScopedThreadRef) => FocusThreadAccess;
}

const timeOf = (iso: string, fallback: number) => {
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? fallback : ms;
};

export function buildFocusDecisions(input: FocusDecisionInput): ReadonlyArray<FocusDecision> {
  const decisions: FocusDecision[] = [];
  const approvals: FocusApprovalCard[] = [];
  const expandedAskers = new Set<string>();
  const addCard = (kind: "summary" | "task", item: FocusAttention) => {
    decisions.push({
      kind,
      key: item.key,
      since: item.since,
      counted: item.counted,
      attention: item,
    });
  };
  for (const item of input.attention) {
    if (!needsDetail(item)) {
      addCard("task", item);
      continue;
    }
    const detail = input.details(item.asker);
    if (detail == null) {
      addCard("summary", item);
      continue;
    }
    // One asker's details hold all its requests, approvals and questions alike; the shell names
    // only the first.
    const askerKey = threadKey(item.asker);
    if (!expandedAskers.has(askerKey)) {
      expandedAskers.add(askerKey);
      const threadAccess = input.access(item.asker);
      for (const approval of detail.approvals) {
        approvals.push({
          ref: item.asker,
          approval,
          access: focusApprovalAccess(threadAccess, approval.requestId),
          attention: item,
        });
      }
      const answersQuestions = focusQuestionAccess(threadAccess);
      for (const userInput of detail.userInputs) {
        decisions.push({
          kind: "question",
          key: JSON.stringify([askerKey, userInput.requestId]),
          since: timeOf(userInput.createdAt, item.since),
          // A question the run keeps working past does not block it.
          counted: answersQuestions && userInput.responseCapability !== "message",
          attention: item,
          userInput,
        });
      }
    }
    // A request its details have no card for still needs the user: they answer it in the thread.
    const requestId = item.request?.id;
    if (
      !detail.approvals.some((approval) => approval.requestId === requestId) &&
      !detail.userInputs.some((userInput) => userInput.requestId === requestId)
    ) {
      addCard("task", item);
    }
  }
  const split = groupFocusApprovals(approvals);
  for (const group of split.groups) {
    decisions.push({
      kind: "approvalGroup",
      key: `group:${group.key}`,
      since: Math.min(...group.entries.map((entry) => approvalSince(entry))),
      counted: true,
      group,
    });
  }
  for (const card of split.singles) {
    decisions.push({
      kind: "approval",
      key: JSON.stringify([threadKey(card.ref), card.approval.requestId]),
      since: approvalSince(card),
      counted: card.access.canRespond,
      card,
    });
  }
  return decisions.sort((a, b) => a.since - b.since || a.key.localeCompare(b.key));
}

function approvalSince(card: {
  readonly approval: ThreadPendingApproval;
  readonly attention: FocusAttention;
}) {
  return timeOf(card.approval.createdAt, card.attention.since);
}

/** One per decision: an approval group is one, as is every other card. */
export function focusBadgeCount(decisions: ReadonlyArray<FocusDecision>): number {
  return decisions.reduce((count, decision) => count + (decision.counted ? 1 : 0), 0);
}
