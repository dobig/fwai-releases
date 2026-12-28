// The name of the assistant's project, also where an older server titled it. The project is found by
// id: one of the user's own may carry the same title.
import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";

import { appAtomRegistry } from "../../rpc/atomRegistry";
import { personalAgentWindowShellsAtom } from "../../state/personalAgent";
import { environmentServerConfigsAtom } from "../../state/server";
import {
  assistantProjectTitle,
  findAssistantProjectKeys,
  type ProjectIdentity,
} from "./assistantProjectKeys";

/** Kept as it was when an unrelated change leaves the projects the same. */
export const assistantProjectKeysAtom = Atom.make((get) =>
  findAssistantProjectKeys(get(personalAgentWindowShellsAtom), get(environmentServerConfigsAtom)),
).pipe(
  Atom.withEquality<ReadonlySet<string>>(
    (left, right) => left.size === right.size && [...left].every((key) => right.has(key)),
  ),
  Atom.withLabel("fwai-assistant-project-keys"),
);

export function useAssistantProjectKeys(): ReadonlySet<string> {
  return useAtomValue(assistantProjectKeysAtom);
}

/** The title outside React, for the window title. */
export function readProjectTitle(
  project: (ProjectIdentity & { readonly title: string }) | null,
): string | null {
  return (
    project &&
    assistantProjectTitle(project.title, project, appAtomRegistry.get(assistantProjectKeysAtom))
  );
}

/** What to show for a project's title: `titleOf(project)(title)`. */
export function useProjectTitle() {
  const keys = useAssistantProjectKeys();
  return (project: ProjectIdentity | null | undefined) =>
    <Title extends string | null>(title: Title): Title | string =>
      project && title !== null ? assistantProjectTitle(title, project, keys) : title;
}

/** Projects for a list that only shows their titles: never write one of these back. */
export function useNamedProjects<Project extends ProjectIdentity & { readonly title: string }>(
  projects: ReadonlyArray<Project>,
): ReadonlyArray<Project> {
  const titleOf = useProjectTitle();
  return projects.map((project) => {
    const title = titleOf(project)(project.title);
    return title === project.title ? project : { ...project, title };
  });
}
