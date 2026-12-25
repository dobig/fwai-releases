import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ScheduledTaskId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { makeThreadShellFixture } from "../../test-fixtures";
import { withoutAutomationFolder } from "./automationOrder";

// Moves plan over the threads the user orders: a thread in the Automations folder is not one,
// while a pinned one or one waiting on the user is.

const environmentId = EnvironmentId.make("environment-1");
const thread = (
  id: string,
  extra: Partial<EnvironmentThreadShell> = {},
): EnvironmentThreadShell => ({
  ...makeThreadShellFixture({ environmentId, id: ThreadId.make(id), title: id }),
  ...extra,
});
const task = ScheduledTaskId.make("task:nightly");

describe("withoutAutomationFolder", () => {
  it("leaves out threads in the Automations folder and keeps pinned or asking ones", () => {
    const shells = [
      thread("user"),
      thread("in-folder", { fwaiScheduledTaskId: task }),
      thread("pinned", { fwaiScheduledTaskId: task, pinnedAt: "2026-06-01T00:00:00.000Z" }),
      thread("asking", { fwaiScheduledTaskId: task, hasPendingApprovals: true }),
    ];
    expect(withoutAutomationFolder(shells).map((shell) => shell.id)).toEqual([
      "user",
      "pinned",
      "asking",
    ]);
  });
});
