import { assert, it } from "@effect/vitest";
import {
  CommandId,
  NodeId,
  type OrchestrationV2Command,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";

import { withMessageAuthor } from "./MessageAuthor.ts";

// R138: the limits a delegated child keeps are the server's word; a client cannot set or clear them.
it("a client-sent delegated_task.request loses the account, ceiling and group delivery it claims", () => {
  const claimed = {
    type: "delegated_task.request",
    commandId: CommandId.make("delegate:forged"),
    parentThreadId: ThreadId.make("thread:parent"),
    parentRunId: RunId.make("run:parent"),
    parentNodeId: NodeId.make("node:parent"),
    task: "look around",
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.1-codex" },
    runtimeMode: "full-access",
    interactionMode: "default",
    createdBy: "user",
    creationSource: "web",
    actingAccountId: "account:mallory",
    runtimeModeCeiling: "full-access",
    originBotDeliveryId: "delivery-forged",
  } as OrchestrationV2Command;
  const sent = withMessageAuthor(claimed, undefined);
  assert.notProperty(sent, "actingAccountId");
  assert.notProperty(sent, "runtimeModeCeiling");
  assert.notProperty(sent, "originBotDeliveryId");
  assert.strictEqual(sent.type, "delegated_task.request");
});

it("a client-sent thread.create's first message loses the group delivery it claims", () => {
  const claimed = {
    type: "thread.create",
    commandId: CommandId.make("create:forged"),
    threadId: ThreadId.make("thread:new"),
    initialMessage: { text: "hi", attachments: [], originBotDeliveryId: "delivery-forged" },
  } as unknown as OrchestrationV2Command;
  const sent = withMessageAuthor(claimed, undefined);
  assert.strictEqual(sent.type, "thread.create");
  if (sent.type === "thread.create") assert.notProperty(sent.initialMessage, "originBotDeliveryId");
});
