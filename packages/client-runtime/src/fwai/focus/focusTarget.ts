// fwai: where Focus's one input sends a message. The user always names the target; when a
// project already has tasks, the user picks one of them or a new task, never this code.
import type { EnvironmentId, ProjectId, ScopedThreadRef } from "@t3tools/contracts";

import type { EnvironmentProject } from "../../state/models.ts";
import type { FocusEnvironment, FocusTask } from "./focusClassify.ts";

export interface FocusProjectRef {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
}

export type FocusTarget =
  | { readonly kind: "task"; readonly ref: ScopedThreadRef }
  | ({ readonly kind: "project" } & FocusProjectRef);

export type FocusTargetResolution =
  /** No target, or one Focus does not know: nothing can be sent. */
  | { readonly kind: "none" }
  /** The target's computer is disconnected. */
  | { readonly kind: "offline" }
  /** Send to this task (`startTurn`). */
  | { readonly kind: "send"; readonly ref: ScopedThreadRef }
  /** Start a new task in this project. */
  | ({ readonly kind: "newTask" } & FocusProjectRef)
  /** The project has active tasks: the user picks one of them or a new task. */
  | {
      readonly kind: "choose";
      readonly candidates: ReadonlyArray<FocusTask>;
      readonly newTask: FocusProjectRef;
    };

export interface FocusTargetContext {
  /** Focus's active tasks (`classifyFocus(...).tasks`). */
  readonly tasks: ReadonlyArray<FocusTask>;
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly environments: ReadonlyArray<FocusEnvironment>;
}

export function resolveFocusTarget(
  target: FocusTarget | null,
  context: FocusTargetContext,
): FocusTargetResolution {
  if (target === null) return { kind: "none" };
  const environment = context.environments.find(
    (env) =>
      env.environmentId ===
      (target.kind === "task" ? target.ref.environmentId : target.environmentId),
  );
  if (environment === undefined) return { kind: "none" };
  if (!environment.connected) return { kind: "offline" };
  if (target.kind === "task") return { kind: "send", ref: target.ref };
  const project = context.projects.find(
    (candidate) =>
      candidate.environmentId === target.environmentId && candidate.id === target.projectId,
  );
  if (project === undefined) return { kind: "none" };
  const newTask = { environmentId: target.environmentId, projectId: target.projectId };
  const candidates = context.tasks.filter(
    (task) =>
      task.ref.environmentId === target.environmentId && task.projectId === target.projectId,
  );
  return candidates.length === 0
    ? { kind: "newTask", ...newTask }
    : { kind: "choose", candidates, newTask };
}

export interface FocusProjectTarget extends FocusProjectRef {
  readonly title: string;
  /** Set when another computer has the same repository, so the two read apart. */
  readonly environmentName: string | null;
}

const repositoryKey = (project: EnvironmentProject) =>
  project.repositoryIdentity?.canonicalKey ?? `title:${project.title}`;

/** Every project on a connected computer as a target, the computer named where it is ambiguous. */
export function focusProjectTargets(
  projects: ReadonlyArray<EnvironmentProject>,
  environments: ReadonlyArray<FocusEnvironment>,
): ReadonlyArray<FocusProjectTarget> {
  const connected = new Map(
    environments.flatMap((env) => (env.connected ? [[env.environmentId, env.name] as const] : [])),
  );
  const listed = projects.filter(
    (project) => connected.has(project.environmentId) && project.archivedAt == null,
  );
  const computers = new Map<string, Set<EnvironmentId>>();
  for (const project of listed) {
    const key = repositoryKey(project);
    const set = computers.get(key) ?? new Set();
    set.add(project.environmentId);
    computers.set(key, set);
  }
  return listed.map((project) => ({
    environmentId: project.environmentId,
    projectId: project.id,
    title: project.title,
    environmentName:
      (computers.get(repositoryKey(project))?.size ?? 0) > 1
        ? (connected.get(project.environmentId) ?? null)
        : null,
  }));
}
