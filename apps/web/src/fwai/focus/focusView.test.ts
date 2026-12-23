import type { ThreadStructureRuntime } from "@t3tools/client-runtime/state/shell";
import { ProviderInstanceId, RunId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { focusDispatchMode } from "./focusView";

const runtime = (status: ThreadStructureRuntime["status"]): ThreadStructureRuntime => ({
  status,
  activeRunId: status === "idle" ? null : RunId.make("run-1"),
  providerInstanceId: ProviderInstanceId.make("codex"),
  providerName: null,
  lastError: null,
});

describe("focusDispatchMode", () => {
  it.each([
    { status: "running", followUp: "queue", expected: "queue" },
    { status: "running", followUp: "steer", expected: "steer" },
    { status: "waiting", followUp: "queue", expected: "queue" },
    { status: "starting", followUp: "queue", expected: "queue" },
    { status: "idle", followUp: "queue", expected: "auto" },
    { status: "completed", followUp: "steer", expected: "auto" },
  ] as const)("$status task, follow-up $followUp → $expected", ({ status, followUp, expected }) => {
    expect(focusDispatchMode(runtime(status), followUp)).toBe(expected);
  });

  it("starts a task with no runtime", () => {
    expect(focusDispatchMode(null, "queue")).toBe("auto");
  });
});
