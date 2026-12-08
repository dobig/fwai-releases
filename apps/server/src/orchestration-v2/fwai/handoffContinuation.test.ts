import { expect, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  type OrchestrationV2Command,
  type OrchestrationV2Run,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import type { ProjectionStoreV2 } from "../ProjectionStore.ts";
import { continuationFields, handoffContinuationFields, maxModeUnderRun } from "./fwaiFields.ts";
import { makeActingAccounts } from "./OrchestratorFwai.ts";

// R116: a worktree handoff's continuation keeps the asking run's ceiling and account.
const threadId = ThreadId.make("thread-handoff");
const collaborator = {
  actingAccountId: "account:bob",
  runtimeModeCeiling: "approval-required",
} as const;

it("a handoff carries the run's ceiling and account onto its continuation run", () => {
  const command = {
    type: "thread.metadata.update",
    commandId: CommandId.make("command-handoff"),
    threadId,
    ...handoffContinuationFields(collaborator),
  } as Extract<OrchestrationV2Command, { readonly type: "thread.metadata.update" }>;
  expect(continuationFields(command)).toEqual(collaborator);
  expect(handoffContinuationFields(undefined)).toEqual({});
});

it("the administrator's limit for a run's work is no broader than its ceiling", () => {
  expect(maxModeUnderRun(undefined, collaborator)).toBe("approval-required");
  expect(maxModeUnderRun("auto", { runtimeModeCeiling: "full-access" })).toBe("auto");
  expect(maxModeUnderRun("auto", undefined)).toBe("auto");
});

it.effect("a continuation naming only its account keeps that account's live run's ceiling", () =>
  Effect.gen(function* () {
    const { resolveActingAccountId } = makeActingAccounts({} as ProjectionStoreV2["Service"]);
    const runs = [
      { id: RunId.make("run-1"), status: "running", ...collaborator },
    ] as unknown as ReadonlyArray<OrchestrationV2Run>;
    const dispatch = {
      type: "message.dispatch",
      commandId: CommandId.make("command-continue"),
      threadId,
      messageId: MessageId.make("message-continue"),
      text: "Go on.",
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "mcp",
      actingAccountId: "account:bob",
    } as Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>;
    expect(yield* resolveActingAccountId(dispatch, runs)).toEqual(collaborator);
  }),
);
