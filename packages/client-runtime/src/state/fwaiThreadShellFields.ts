// fwai: what fwai adds to a list's thread shell. No runtime imports, so `models.ts` can spread it.
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts";

/** The scheduled task whose run opened the thread (Automations) and its group AI binding. */
export const fwaiThreadShellFields = (
  thread: Pick<OrchestrationV2ThreadShell, "fwaiScheduledTaskId" | "fwaiGroupBot">,
) => ({
  ...(thread.fwaiScheduledTaskId === undefined
    ? {}
    : { fwaiScheduledTaskId: thread.fwaiScheduledTaskId }),
  ...(thread.fwaiGroupBot === undefined ? {} : { fwaiGroupBot: thread.fwaiGroupBot }),
});
