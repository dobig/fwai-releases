// fwai: fwai Bot's window and project under its name, also where an older server titled them. Both are
// known by id: a thread or project of the user's own may carry the same title.
import {
  FWAI_BOT_NAME,
  FWAI_BOT_OLD_TITLE,
  type ProjectId,
  type ServerConfig,
} from "@t3tools/contracts";

import { isPersonalAgentWindowThreadId } from "./personalAgentThreads.ts";

/** A thread's title; the agent's window by its name unless its owner chose another. */
export const shownAgentWindowTitle = (thread: {
  readonly id: string;
  readonly title: string;
}): string =>
  thread.title === FWAI_BOT_OLD_TITLE && isPersonalAgentWindowThreadId(thread.id)
    ? FWAI_BOT_NAME
    : thread.title;

const named = new WeakMap<object, unknown>();

/** The project a server made for the agent, by its name; the same object for the same project. */
export function withAgentProjectTitle<
  Project extends { readonly id: ProjectId; readonly title: string },
>(
  project: Project | null,
  config:
    | Partial<Pick<ServerConfig, "fwaiPersonalAgentProjectId" | "scratchWorkspaceRoot">>
    | null
    | undefined,
): Project | null {
  if (project?.title !== FWAI_BOT_OLD_TITLE) return project;
  if (project.id !== config?.fwaiPersonalAgentProjectId) return project;
  const known = named.get(project) as Project | undefined;
  if (known !== undefined) return known;
  const next = { ...project, title: FWAI_BOT_NAME };
  named.set(project, next);
  return next;
}
