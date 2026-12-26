// The name the server gives the assistant's project, shown translated. The project is found by
// id: one of the user's own may carry the same title.
import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import { msg, useMessages } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { environmentServerConfigsAtom } from "../../state/server";
import { environmentThreadShells } from "../../state/threads";
import {
  findAssistantProjectKeys,
  isAssistantProject,
  type ProjectIdentity,
} from "./assistantProjectKeys";

/** The title the server gives the project; one the owner chose is kept. */
const STORED_TITLE = "Personal agent";

/** Kept as it was when an unrelated change leaves the projects the same. */
export const assistantProjectKeysAtom = Atom.make((get) =>
  findAssistantProjectKeys(
    get(environmentThreadShells.quietThreadShellsAtom),
    get(environmentServerConfigsAtom),
  ),
).pipe(
  Atom.withEquality<ReadonlySet<string>>(
    (left, right) => left.size === right.size && [...left].every((key) => right.has(key)),
  ),
  Atom.withLabel("fwai-assistant-project-keys"),
);

export function useAssistantProjectKeys(): ReadonlySet<string> {
  return useAtomValue(assistantProjectKeysAtom);
}

export function assistantProjectTitle(
  title: string,
  project: ProjectIdentity,
  assistantProjectKeys: ReadonlySet<string> | undefined,
  m: MessageResolver,
): string {
  return title === STORED_TITLE &&
    assistantProjectKeys !== undefined &&
    isAssistantProject(project, assistantProjectKeys)
    ? m(msg("Personal agent"))
    : title;
}

/** The title outside React, for the window title. */
export function readProjectTitle(
  project: (ProjectIdentity & { readonly title: string }) | null,
  m: MessageResolver,
): string | null {
  return (
    project &&
    assistantProjectTitle(project.title, project, appAtomRegistry.get(assistantProjectKeysAtom), m)
  );
}

/** What to show for a project's title: `titleOf(project)(title)`. */
export function useProjectTitle() {
  const m = useMessages();
  const keys = useAssistantProjectKeys();
  return (project: ProjectIdentity | null | undefined) =>
    <Title extends string | null>(title: Title): Title | string =>
      project && title !== null ? assistantProjectTitle(title, project, keys, m) : title;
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
