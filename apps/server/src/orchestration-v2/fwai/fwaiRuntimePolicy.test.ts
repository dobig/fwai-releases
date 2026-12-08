import { assert, it } from "@effect/vitest";

import { capRunPolicy, capRuntimePolicy } from "./fwaiRuntimePolicy.ts";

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

it("lets only a group chat run answer its schedule tools' approvals itself", () => {
  const policy = {
    runtimeMode: "approval-required" as const,
    interactionMode: "default" as const,
    cwd: null,
  };
  assert.strictEqual(capRunPolicy(policy, {}), policy);
  assert.deepEqual(capRunPolicy(policy, { originBotDeliveryId: "delivery-1" }), {
    ...policy,
    approveGroupScheduleTools: true,
  });
});
