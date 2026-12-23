// fwai: how Focus's screen reads the shared Focus snapshot: which projects have something waiting,
// what a project filter keeps, and which questions answer with one tap.
import type { FocusApprovalGroup } from "@t3tools/client-runtime/fwai/focus/focusApprovals";
import type { FocusEnvironment, FocusTask } from "@t3tools/client-runtime/fwai/focus/focusClassify";
import type {
  FocusApprovalCard,
  FocusDecision,
} from "@t3tools/client-runtime/fwai/focus/focusDecisions";
import {
  focusProjectTargets,
  type FocusProjectRef,
} from "@t3tools/client-runtime/fwai/focus/focusTarget";
import {
  type ActiveTurnComposerAction,
  resolveComposerDispatchMode,
} from "@t3tools/client-runtime/state/composer-dispatch";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import type { ThreadStructureRuntime } from "@t3tools/client-runtime/state/shell";
import type {
  ThreadPendingUserInput,
  ThreadUserInputQuestion,
} from "@t3tools/client-runtime/state/thread-requests";

import { derivePhase } from "../../session-logic";

/** A question with a single choice of at most this many options is answered on its card. */
const FOCUS_DIRECT_CHOICE_LIMIT = 4;

function decisionTasks(decision: FocusDecision): ReadonlyArray<FocusTask> {
  switch (decision.kind) {
    case "approvalGroup":
      return decision.group.entries.map((entry) => entry.attention.task);
    case "approval":
      return [decision.card.attention.task];
    default:
      return [decision.attention.task];
  }
}

export const sameProject = (a: FocusProjectRef, b: FocusProjectRef) =>
  a.environmentId === b.environmentId && a.projectId === b.projectId;

const inProject = (task: FocusTask, project: FocusProjectRef) =>
  task.ref.environmentId === project.environmentId && task.projectId === project.projectId;

/** The decisions about `project`; a group keeps only that project's entries. */
export function filterDecisions(
  decisions: ReadonlyArray<FocusDecision>,
  project: FocusProjectRef | null,
): ReadonlyArray<FocusDecision> {
  if (project === null) return decisions;
  return decisions.flatMap((decision): ReadonlyArray<FocusDecision> => {
    if (decision.kind !== "approvalGroup") {
      return decisionTasks(decision).some((task) => inProject(task, project)) ? [decision] : [];
    }
    const entries = decision.group.entries.filter((entry) =>
      inProject(entry.attention.task, project),
    );
    if (entries.length === 0) return [];
    if (entries.length === decision.group.entries.length) return [decision];
    return [{ ...decision, group: { ...decision.group, entries } }];
  });
}

export interface FocusPendingProject extends FocusProjectRef {
  readonly key: string;
  readonly title: string;
  readonly environmentName: string | null;
  /** Decisions that name one of its tasks. */
  readonly count: number;
}

/** Projects with something waiting, most waiting first. */
export function pendingProjects(
  decisions: ReadonlyArray<FocusDecision>,
  projects: ReadonlyArray<EnvironmentProject>,
  environments: ReadonlyArray<FocusEnvironment>,
): ReadonlyArray<FocusPendingProject> {
  const counts = new Map<string, { readonly ref: FocusProjectRef; count: number }>();
  for (const decision of decisions) {
    const seen = new Set<string>();
    for (const task of decisionTasks(decision)) {
      const key = JSON.stringify([task.ref.environmentId, task.projectId]);
      if (seen.has(key)) continue;
      seen.add(key);
      const entry = counts.get(key);
      if (entry) entry.count++;
      else
        counts.set(key, {
          ref: { environmentId: task.ref.environmentId, projectId: task.projectId },
          count: 1,
        });
    }
  }
  const targets = focusProjectTargets(projects, environments);
  return [...counts]
    .map(([key, { ref, count }]) => {
      const target = targets.find((candidate) => sameProject(candidate, ref));
      return {
        ...ref,
        key,
        title: target?.title ?? ref.projectId,
        environmentName: target?.environmentName ?? null,
        count,
      };
    })
    .sort((a, b) => b.count - a.count || a.title.localeCompare(b.title));
}

/** What a group's header names: the command's program and subcommand, or null for file kinds. */
export function commandGroupTitle(group: FocusApprovalGroup<FocusApprovalCard>): string | null {
  if (group.requestKind !== "command") return null;
  const signature = group.key.slice("command:".length);
  if (signature.startsWith("exact:")) return signature.slice("exact:".length);
  try {
    const [program, subcommand, flags] = JSON.parse(signature.slice("sig:".length)) as [
      string,
      ReadonlyArray<string>,
      ReadonlyArray<string>,
    ];
    return [program, ...subcommand, ...flags].join(" ");
  } catch {
    return group.entries[0]?.approval.detail ?? null;
  }
}

/** The distinct full commands of a group, in order. */
export function distinctDetails(
  group: FocusApprovalGroup<FocusApprovalCard>,
): ReadonlyArray<string> {
  return [...new Set(group.entries.map((entry) => entry.approval.detail ?? ""))].filter(
    (detail) => detail !== "",
  );
}

/**
 * The question to answer on the card: the request asks one question with a single choice of at
 * most four options, allows no answer of its own, and its run is live to take the answer.
 */
export function directChoiceQuestion(
  userInput: ThreadPendingUserInput,
): ThreadUserInputQuestion | null {
  if (userInput.responseCapability !== "live" || userInput.questions.length !== 1) return null;
  const question = userInput.questions[0]!;
  if (question.multiSelect || question.allowCustomAnswer !== false) return null;
  if (question.options.length === 0 || question.options.length > FOCUS_DIRECT_CHOICE_LIMIT) {
    return null;
  }
  return question;
}

/** The latest message's last sentence, on one line. */
export function lastSentence(text: string | null): string | null {
  if (text === null) return null;
  const lines = text
    .split("\n")
    .map((line) => line.replace(/^[\s>*#-]+/, "").trim())
    .filter((line) => line !== "");
  const line = lines.at(-1);
  if (line === undefined) return null;
  const sentences = line.split(/(?<=[.!?。！？])\s*/).filter((part) => part.trim() !== "");
  return sentences.at(-1)?.trim() ?? line;
}

/** The `@` word the caret is in, which picks a target, or null. */
export function targetQuery(
  draft: string,
  caret: number,
): { readonly start: number; readonly query: string } | null {
  const before = draft.slice(0, caret);
  const match = /(^|\s)@([^\s@]*)$/.exec(before);
  if (match === null) return null;
  const start = caret - match[2]!.length - 1;
  return { start, query: match[2]! };
}

/**
 * How a message to a task goes out, as the thread composer sends it: to a running task by the
 * user's follow-up behaviour. The composer steers while approvals wait because its send declines
 * them; Focus leaves them on their cards, so it keeps the user's choice.
 */
export function focusDispatchMode(
  runtime: ThreadStructureRuntime | null,
  followUpBehavior: ActiveTurnComposerAction,
) {
  const phase = derivePhase(runtime);
  return resolveComposerDispatchMode({
    running: phase === "running" || phase === "connecting",
    alternateModifier: false,
    activeTurnDefault: followUpBehavior,
  });
}
