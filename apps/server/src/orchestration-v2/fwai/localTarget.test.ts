import { expect, it } from "@effect/vitest";
import {
  CommandId,
  FwaiLocalDeviceId,
  MessageId,
  type OrchestrationV2Command,
  type OrchestrationV2Run,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { callerHandoffRun } from "../../mcp/fwai/callerRun.ts";
import type { ProjectionStoreV2 } from "../ProjectionStore.ts";
import {
  continuationFields,
  createdThreadFields,
  delegatedRunFields,
  handoffContinuationFields,
  launchLocalTargetFields,
  metadataFields,
  rememberedLocalTargetFields,
  runFields,
} from "./fwaiFields.ts";
import { makeActingAccounts } from "./OrchestratorFwai.ts";

// A turn's computer follows its work into delegated children, continuations and handoffs.
const threadId = ThreadId.make("thread-local");
const mac = FwaiLocalDeviceId.make("0f8fad5b-d9cb-469f-a165-70867728950e");
const ownerRun = {
  id: RunId.make("run-1"),
  threadId,
  status: "running",
  localTarget: mac,
} as unknown as OrchestrationV2Run;

type Dispatch = Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>;
const dispatch = (extra: Partial<Dispatch>) =>
  ({
    type: "message.dispatch",
    commandId: CommandId.make("command-1"),
    threadId,
    messageId: MessageId.make("message-1"),
    text: "Go on.",
    attachments: [],
    dispatchMode: { type: "queue_after_active" },
    createdBy: "agent",
    creationSource: "mcp",
    ...extra,
  }) as Dispatch;

const { resolveActingAccountId } = makeActingAccounts({} as ProjectionStoreV2["Service"]);

it("a run keeps the computer its message named, and only when it named one", () => {
  expect(runFields({ localTarget: mac })).toEqual({ localTarget: mac });
  expect(runFields({})).toEqual({});
});

it("a delegated child runs commands on its parent run's computer", () => {
  expect(delegatedRunFields(ownerRun, {}).localTarget).toBe(mac);
  expect(delegatedRunFields({}, {})).toEqual({});
});

it("a worktree handoff's continuation keeps the asking run's computer", () => {
  const handoff = callerHandoffRun(ownerRun, {});
  const command = {
    type: "thread.metadata.update",
    commandId: CommandId.make("command-handoff"),
    threadId,
    ...handoffContinuationFields(handoff),
  } as Extract<OrchestrationV2Command, { readonly type: "thread.metadata.update" }>;
  expect(command.continuationLocalTarget).toBe(mac);
  expect(continuationFields(command).localTarget).toBe(mac);
});

it("a thread remembers a computer, and forgets it with null", () => {
  const update = (fwaiLocalTarget: FwaiLocalDeviceId | null) =>
    ({
      type: "thread.metadata.update",
      commandId: CommandId.make("command-meta"),
      threadId,
      fwaiLocalTarget,
    }) as Extract<OrchestrationV2Command, { readonly type: "thread.metadata.update" }>;
  expect(metadataFields(update(mac))).toEqual({ fwaiLocalTarget: mac });
  expect(metadataFields(update(null))).toEqual({ fwaiLocalTarget: null });
});

it("a launch's first message names its run's computer, and the new thread remembers it", () => {
  const first = { messageId: MessageId.make("message-1"), text: "Go", attachments: [] };
  expect(launchLocalTargetFields({ initialMessage: { ...first, localTarget: mac } })).toEqual({
    localTarget: mac,
  });
  expect(launchLocalTargetFields({ initialMessage: first })).toEqual({});
  expect(launchLocalTargetFields({})).toEqual({});
  expect(createdThreadFields({ initialMessage: { ...first, localTarget: mac } })).toEqual({
    fwaiLocalTarget: mac,
  });
  expect(createdThreadFields({ initialMessage: first })).toEqual({});
  expect(rememberedLocalTargetFields({ localTarget: mac })).toEqual({ fwaiLocalTarget: mac });
  expect(rememberedLocalTargetFields({})).toEqual({});
});

it.effect("a continuation of a run keeps its computer; the command's own wins", () =>
  Effect.gen(function* () {
    const other = FwaiLocalDeviceId.make("7c9e6679-7425-40de-944b-e07fc1f90ae7");
    const continued = dispatch({ manualContinuationOfRunId: ownerRun.id });
    expect((yield* resolveActingAccountId(continued, [ownerRun])).localTarget).toBe(mac);
    const picked = dispatch({ manualContinuationOfRunId: ownerRun.id, localTarget: other });
    expect((yield* resolveActingAccountId(picked, [ownerRun])).localTarget).toBe(other);
  }),
);

it.effect("a new turn without a computer leaves it to the thread's remembered one", () =>
  Effect.gen(function* () {
    expect((yield* resolveActingAccountId(dispatch({}), [ownerRun])).localTarget).toBeUndefined();
    const forAccount = dispatch({ actingAccountId: "account:bob", localTarget: mac });
    expect((yield* resolveActingAccountId(forAccount, [])).localTarget).toBe(mac);
  }),
);
