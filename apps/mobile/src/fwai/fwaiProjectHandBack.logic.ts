// fwai: the state of the add-project hand-back (see fwaiProjectHandBack.ts): which screen asked,
// and whether the flow on top of it still serves that screen.
import type { NavigationState, ParamListBase } from "@react-navigation/native";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts";

export interface ProjectHandBack {
  /** The route that asked; the flow hands back only while it is in the stack below the flow. */
  readonly routeKey: string;
  readonly environmentId: EnvironmentId;
  readonly onProject: (projectId: ProjectId) => void;
}

type StackState = Pick<NavigationState<ParamListBase>, "index" | "routes">;

let current: ProjectHandBack | null = null;

/**
 * Starts a hand-back to `routeKey`; the returned function ends it, which that screen calls when it
 * is on top again or goes.
 */
export function startProjectHandBack(handBack: ProjectHandBack): () => void {
  current = handBack;
  return () => {
    if (current === handBack) current = null;
  };
}

export function activeHandBack(state: StackState | undefined): ProjectHandBack | null {
  const handBack = current;
  if (handBack === null || state === undefined) return null;
  const index = state.routes.findIndex((route) => route.key === handBack.routeKey);
  return index !== -1 && state.index > index ? handBack : null;
}

/**
 * Hands the project back, once, and says how many screens to pop to the asking one; null when no
 * hand-back is active. A project of another environment only returns.
 */
export function takeProjectHandBack(
  state: StackState | undefined,
  project: { readonly environmentId: EnvironmentId; readonly projectId: ProjectId },
): number | null {
  const handBack = activeHandBack(state);
  if (state === undefined || handBack === null) return null;
  current = null;
  if (project.environmentId === handBack.environmentId) handBack.onProject(project.projectId);
  return state.index - state.routes.findIndex((route) => route.key === handBack.routeKey);
}
