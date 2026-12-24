import { assert, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  type OrchestrationV2Command,
  ProviderThreadId,
  type OrchestrationV2Run,
  RunId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import type * as ProjectionStore from "../ProjectionStore.ts";
import {
  collaboratorDispatchMode,
  continuationFields,
  delegatedRunFields,
  handoffContinuationFields,
  narrowedIdentity,
  runFields,
  steerFollowUpRunFields,
  steerRefusal,
  wakeOriginClientFields,
} from "./fwaiFields.ts";
import { withMessageAuthor } from "./MessageAuthor.ts";
import { makeActingAccounts } from "./OrchestratorFwai.ts";

// A run a scheduled task or webhook started is stamped `unattended`, and so is every run that
// comes of it: nobody is there to answer a confirm card (the permissions design §6a item 8).

const threadId = ThreadId.make("thread-nightly");
const scheduledRun = {
  id: RunId.make("run-nightly"),
  threadId,
  status: "running",
  unattended: true,
} as unknown as OrchestrationV2Run;

const store = {
  getThreadRecords: () => Effect.succeed({ runs: [] }),
} as unknown as ProjectionStore.ProjectionStoreV2["Service"];

const dispatch = (
  more: Partial<Extract<OrchestrationV2Command, { type: "message.dispatch" }>>,
): Extract<OrchestrationV2Command, { type: "message.dispatch" }> =>
  ({
    type: "message.dispatch",
    commandId: CommandId.make("message"),
    messageId: MessageId.make("message"),
    threadId,
    text: "run",
    attachments: [],
    createdBy: "user",
    creationSource: "server",
    dispatchMode: { type: "queue_after_active" },
    ...more,
  }) as Extract<OrchestrationV2Command, { type: "message.dispatch" }>;

it.effect("a scheduled task's message and its continuations run unattended", () =>
  Effect.gen(function* () {
    const { resolveActingAccountId } = makeActingAccounts(store);
    const scheduled = yield* resolveActingAccountId(
      dispatch({ scheduledTaskId: ScheduledTaskId.make("task-nightly") }),
      [],
    );
    assert.strictEqual(runFields(scheduled).unattended, true);
    const followUp = yield* resolveActingAccountId(
      dispatch({ steerFollowUpOfRunId: scheduledRun.id }),
      [scheduledRun],
    );
    assert.strictEqual(runFields(followUp).unattended, true);
    // A person's own message is attended.
    const typed = yield* resolveActingAccountId(dispatch({}), [scheduledRun]);
    assert.isUndefined(runFields(typed).unattended);
  }),
);

it("what an unattended run delegates, hands off, steers or is answered for stays unattended", () => {
  assert.strictEqual(delegatedRunFields(scheduledRun, {}).unattended, true);
  assert.strictEqual(delegatedRunFields({}, { unattended: true }).unattended, true);
  assert.isUndefined(delegatedRunFields({}, {}).unattended);
  const handoff = handoffContinuationFields(scheduledRun);
  assert.strictEqual(handoff.continuationUnattended, true);
  assert.strictEqual(
    continuationFields({
      type: "thread.metadata.update",
      commandId: CommandId.make("handoff"),
      threadId,
      ...handoff,
    }).unattended,
    true,
  );
  assert.strictEqual(steerFollowUpRunFields(scheduledRun).unattended, true);
  assert.strictEqual(narrowedIdentity([undefined, scheduledRun]).unattended, true);
  assert.isUndefined(narrowedIdentity([{}]).unattended);
});

it("a client cannot claim a run is unattended, nor clear it", () => {
  const claimed = withMessageAuthor(dispatch({ unattended: true }), undefined);
  assert.notProperty(claimed, "unattended");
  const continuation = withMessageAuthor(
    {
      type: "thread.metadata.update",
      commandId: CommandId.make("claimed"),
      threadId,
      continuationUnattended: false,
    },
    undefined,
  );
  assert.notProperty(continuation, "continuationUnattended");
});

it("an unattended message never steers an attended run, so it keeps the stamp", () => {
  const attended = { id: RunId.make("run-typed"), threadId } as unknown as OrchestrationV2Run;
  const steer = { type: "steer_active", targetRunId: attended.id } as const;
  const queue = { type: "queue_after_active" };
  assert.deepEqual(collaboratorDispatchMode(steer, [attended], { unattended: true }), queue);
  assert.deepEqual(
    collaboratorDispatchMode({ ...steer, type: "restart_active" }, [attended], {
      unattended: true,
    }),
    queue,
  );
  assert.deepEqual(
    collaboratorDispatchMode({ ...steer, targetRunId: scheduledRun.id }, [scheduledRun], {
      unattended: true,
    }),
    { ...steer, targetRunId: scheduledRun.id },
  );
  // An attended message may still steer an unattended run: it only adds a person.
  assert.deepEqual(
    collaboratorDispatchMode({ ...steer, targetRunId: scheduledRun.id }, [scheduledRun], {}),
    { ...steer, targetRunId: scheduledRun.id },
  );
  assert.strictEqual(
    steerRefusal(scheduledRun, attended.id, [attended]),
    "An unattended run cannot steer an attended run.",
  );
  assert.isUndefined(steerRefusal(scheduledRun, scheduledRun.id, [scheduledRun]));
});

it("a provider's wake-up of an unattended run's background work stays unattended", () => {
  const providerThreadId = ProviderThreadId.make("provider-thread-nightly");
  const run = (fields: object) =>
    ({ providerThreadId, startedAt: 1, ordinal: 1, ...fields }) as unknown as OrchestrationV2Run;
  assert.deepStrictEqual(wakeOriginClientFields([run({ unattended: true })], providerThreadId), {
    unattended: true,
  });
  assert.deepStrictEqual(wakeOriginClientFields([run({})], providerThreadId), {});
});
