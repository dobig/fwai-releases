// fwai: the add-project flow, opened from a screen that wants the project back (adding a group AI)
// instead of a new task in it. Every way the flow ends (a new folder, one that is already a
// project, a clone, a new repository) goes back to that screen with the project.
import {
  type NavigationState,
  type ParamListBase,
  StackActions,
  useNavigation,
} from "@react-navigation/native";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts";

import { activeHandBack, takeProjectHandBack } from "./fwaiProjectHandBack.logic";

export { startProjectHandBack } from "./fwaiProjectHandBack.logic";

/**
 * While handing back, the flow adds the project to the asking screen's environment only. Read at
 * render: the hand-back starts before the flow's screens are pushed.
 */
export function useHandBackEnvironmentOptions<T extends { readonly environmentId: EnvironmentId }>(
  options: ReadonlyArray<T>,
): ReadonlyArray<T> {
  const environmentId = activeHandBack(useNavigation().getState())?.environmentId ?? null;
  return environmentId === null
    ? options
    : options.filter((option) => option.environmentId === environmentId);
}

/** An environment that can start a new repository, as "New project" lists them. */
export const canCreateNew = (option: { readonly newProjectsRoot: string | null }): boolean =>
  option.newProjectsRoot !== null;

/** Hands the project back and returns to the asking screen; false when no hand-back is active. */
export function handBackProject(
  navigation: {
    readonly getState: () => NavigationState<ParamListBase> | undefined;
    readonly dispatch: (action: ReturnType<typeof StackActions.pop>) => void;
  },
  project: { readonly environmentId: EnvironmentId; readonly projectId: ProjectId },
): boolean {
  const popCount = takeProjectHandBack(navigation.getState(), project);
  if (popCount === null) return false;
  navigation.dispatch(StackActions.pop(popCount));
  return true;
}
