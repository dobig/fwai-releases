// fwai: general mode never starts a chat in the assistant's folder, which holds its private memory.
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { ScopedProjectRef } from "@t3tools/contracts";

import type { NewThreadHandler } from "../../hooks/useHandleNewThread";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { readThreadShells } from "../../state/entities";
import { projectEnvironment } from "../../state/projects";
import { environmentServerConfigsAtom } from "../../state/server";
import { findAssistantProjectKeys, isAssistantProject } from "./assistantProjectKeys";
import { readProfessionalMode } from "./professionalMode";

/** For every way to a new chat that takes its project from the page it is on. */
export function startsOutsideProject({ environmentId, projectId }: ScopedProjectRef): boolean {
  if (readProfessionalMode()) return false;
  const configs = appAtomRegistry.get(environmentServerConfigsAtom);
  const keys = findAssistantProjectKeys(readThreadShells(), configs);
  return isAssistantProject({ environmentId, id: projectId }, keys);
}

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
