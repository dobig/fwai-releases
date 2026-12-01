import { assert, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  type OrchestrationV2Run,
  RunId,
  ThreadId,
  type ThreadShare,
} from "@t3tools/contracts";

import {
  actingAccountFields,
  collaboratorDispatchMode,
  continuedRunFields,
  metadataUpdateNote,
  quotaProjectChanged,
  shareCountFields,
  steerRefusal,
} from "./fwaiFields.ts";

const threadId = ThreadId.make("thread:fwai-fields");
const run = (id: string, fields: Partial<OrchestrationV2Run> = {}) =>
  ({ id: RunId.make(id), status: "running", ...fields }) as OrchestrationV2Run;

it("queues a collaborator's steer unless the target acts for them under a ceiling as narrow", () => {
  const steer = { type: "steer_active" as const, targetRunId: RunId.make("owner") };
  const queue = { type: "queue_after_active" };
  const owner = run("owner");
  const theirs = run("owner", {
    actingAccountId: "collaborator",
    runtimeModeCeiling: "approval-required",
  });
  assert.deepEqual(collaboratorDispatchMode(steer, [owner], {}), steer);
  assert.deepEqual(
    collaboratorDispatchMode(steer, [owner], { actingAccountId: "collaborator" }),
    queue,
  );
  assert.deepEqual(
    collaboratorDispatchMode(steer, [theirs], {
      actingAccountId: "collaborator",
      runtimeModeCeiling: "approval-required",
    }),
    steer,
  );
  assert.deepEqual(
    collaboratorDispatchMode(steer, [owner], { runtimeModeCeiling: "full-access" }),
    queue,
  );
  const restart = { type: "restart_active" as const, targetRunId: RunId.make("owner") };
  assert.deepEqual(
    collaboratorDispatchMode(restart, [theirs], { runtimeModeCeiling: "approval-required" }),
    queue,
  );
});

it("lets a queued message steer only a run acting for the same account", () => {
  const target = RunId.make("target");
  assert.isUndefined(steerRefusal(run("queued"), target, [run("target")]));
  assert.isString(steerRefusal(run("queued", { actingAccountId: "a" }), target, [run("target")]));
  assert.isUndefined(
    steerRefusal(run("queued", { actingAccountId: "a" }), target, [
      run("target", { actingAccountId: "a" }),
    ]),
  );
});

it("carries the link task of the run a message continues", () => {
  const linkTask = { taskId: "task" } as unknown as NonNullable<OrchestrationV2Run["linkTask"]>;
  const message = {
    type: "message.dispatch" as const,
    commandId: CommandId.make("continue"),
    threadId,
    messageId: MessageId.make("continue"),
    text: "",
    attachments: [],
    createdBy: "agent" as const,
    creationSource: "server" as const,
    dispatchMode: { type: "queue_after_active" as const },
  };
  const runs = [run("linked", { linkTask })];
  assert.deepEqual(
    continuedRunFields({ ...message, restartContinuationOfRunId: RunId.make("linked") }, runs),
    { linkTask },
  );
  assert.deepEqual(continuedRunFields({ ...message, senderThreadId: threadId }, runs), {
    linkTask,
  });
  assert.deepEqual(continuedRunFields(message, runs), {});
});

it("counts a thread's shares and the ones awaiting approval", () => {
  const shares = [{ status: "proposed" }, { status: "active" }] as unknown as Array<ThreadShare>;
  assert.deepEqual(shareCountFields(shares), { shareCount: 2, proposedShareCount: 1 });
  assert.deepEqual(shareCountFields(undefined), { shareCount: 0, proposedShareCount: 0 });
});

it("restarts the session only when the quota project changes", () => {
  const update = {
    type: "thread.metadata.update" as const,
    commandId: CommandId.make("quota"),
    threadId,
  };
  assert.isTrue(quotaProjectChanged({ ...update, fwaiGatewayProjectId: "p2" }, {}));
  assert.isFalse(
    quotaProjectChanged({ ...update, fwaiGatewayProjectId: "p2" }, { fwaiGatewayProjectId: "p2" }),
  );
  assert.isFalse(quotaProjectChanged(update, { fwaiGatewayProjectId: "p2" }));
  assert.equal(metadataUpdateNote(update), "Quota project changed.");
  assert.isUndefined(metadataUpdateNote({ ...update, worktreePath: "/w" }));
});

it("copies the acting account but not the ceiling", () => {
  assert.deepEqual(
    actingAccountFields(run("r", { actingAccountId: "a", runtimeModeCeiling: "auto" })),
    { actingAccountId: "a" },
  );
  assert.deepEqual(actingAccountFields(run("r")), {});
});
