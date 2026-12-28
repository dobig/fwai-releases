// fwai: the app never starts a chat in the assistant's folder, which holds its private memory.
import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { ScopedProjectRef } from "@t3tools/contracts";

import type { NewThreadHandler } from "../../hooks/useHandleNewThread";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { readProjects, readThreadShells } from "../../state/entities";
import { projectEnvironment } from "../../state/projects";
import { environmentServerConfigsAtom } from "../../state/server";
import {
  findAssistantProjectKeys,
  isAssistantProject,
  type ProjectIdentity,
  withoutAssistantProjects,
} from "./assistantProjectKeys";

const readAssistantKeys = () =>
  findAssistantProjectKeys(readThreadShells(), appAtomRegistry.get(environmentServerConfigsAtom));

/** For every way to a new chat that takes its project from the page it is on. */
export function startsOutsideProject({ environmentId, projectId }: ScopedProjectRef): boolean {
  return isAssistantProject({ environmentId, id: projectId }, readAssistantKeys());
}

/**
 * The projects a new chat may default to. Apart from `useChatProjects`, whose thread state the
 * hook for new threads must not load.
 */
export function useWithoutAssistantProjects<Project extends ProjectIdentity>(
  projects: ReadonlyArray<Project>,
): ReadonlyArray<Project> {
  const configs = useAtomValue(environmentServerConfigsAtom);
  return withoutAssistantProjects(projects, findAssistantProjectKeys(readThreadShells(), configs));
}

/** The same outside React. */
export const readChatProjects = () => withoutAssistantProjects(readProjects(), readAssistantKeys());

/** Opens the chat without a project instead; null when the computer cannot. */
export async function openChatOutsideProject(
  handleNewThread: NewThreadHandler,
  { environmentId }: ScopedProjectRef,
  options: Parameters<NewThreadHandler>[1],
): ReturnType<NewThreadHandler> {
  const { openScratch } = projectEnvironment;
  const opened = await runAtomCommand(
    appAtomRegistry,
    openScratch,
    { environmentId, input: {} },
    { label: openScratch.label },
  );
  if (opened._tag === "Failure") return null;
  return handleNewThread(scopeProjectRef(environmentId, opened.value.id), {
    ...(options?.replace === undefined ? {} : { replace: options.replace }),
    ...(options?.prompt === undefined ? {} : { prompt: options.prompt }),
  });
}
