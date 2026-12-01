import { assert, it } from "@effect/vitest";

import { capRuntimePolicy } from "./fwaiRuntimePolicy.ts";

it("holds a run under its ceiling and drops overrides that could be broader", () => {
  const policy = {
    runtimeMode: "full-access" as const,
    interactionMode: "default" as const,
    cwd: null,
    approvalPolicy: "never",
    sandboxPolicy: { type: "dangerFullAccess" },
  };
  assert.deepEqual(capRuntimePolicy(policy, "approval-required"), {
    runtimeMode: "approval-required",
    interactionMode: "default",
    cwd: null,
  });
  assert.strictEqual(capRuntimePolicy(policy, undefined), policy);
  const narrow = { ...policy, runtimeMode: "approval-required" as const };
  assert.strictEqual(capRuntimePolicy(narrow, "full-access"), narrow);
});
