// fwai: what fwai adds to a list's thread shell. Imports nothing from `state`, so `models.ts` can
// spread it.
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts";

import { shownAgentWindowTitle } from "../fwai/agentNames.ts";
import { isPersonalAgentWindowThreadId } from "../fwai/personalAgentThreads.ts";

/** The scheduled task whose run opened the thread, its group AI binding, and fwai Bot's name. */
export const fwaiThreadShellFields = (
  thread: Pick<OrchestrationV2ThreadShell, "id" | "title" | "fwaiScheduledTaskId" | "fwaiGroupBot">,
) => ({
  ...(isPersonalAgentWindowThreadId(thread.id) ? { title: shownAgentWindowTitle(thread) } : {}),
  ...(thread.fwaiScheduledTaskId === undefined
    ? {}
    : { fwaiScheduledTaskId: thread.fwaiScheduledTaskId }),
  ...(thread.fwaiGroupBot === undefined ? {} : { fwaiGroupBot: thread.fwaiGroupBot }),
});
