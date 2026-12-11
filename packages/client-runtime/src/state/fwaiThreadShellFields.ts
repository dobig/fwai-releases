// fwai: what fwai adds to a list's thread shell. No runtime imports, so `models.ts` can spread it.
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts";

/** The scheduled task whose run opened the thread; lists keep it in Automations. */
export const fwaiThreadShellFields = (
  thread: Pick<OrchestrationV2ThreadShell, "fwaiScheduledTaskId">,
) =>
  thread.fwaiScheduledTaskId === undefined
    ? {}
    : { fwaiScheduledTaskId: thread.fwaiScheduledTaskId };
