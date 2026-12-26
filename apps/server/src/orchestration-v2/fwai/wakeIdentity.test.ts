// fwai: who a provider's own wake-up acts as. In a side chat where a group request waits in the
// background it is that request's turn; a task's completion, or a request with no run there,
// keeps the owner client fallback.
import { afterEach, assert, describe, it } from "@effect/vitest";
import {
  AuthSessionId,
  ProviderThreadId,
  RunId,
  ThreadId,
  type OrchestrationV2Run,
} from "@t3tools/contracts";

import * as FwaiFields from "./fwaiFields.ts";
import { registerWakeDeliveryResolver } from "./fwaiWakeIdentity.ts";

const sideChat = ThreadId.make("thread:side-chat");
const providerThreadId = ProviderThreadId.make("provider-thread:side-chat");

const run = (fields: Partial<OrchestrationV2Run> & { readonly ordinal: number }) =>
  ({
    id: RunId.make(`run-${fields.ordinal}`),
    threadId: sideChat,
    providerThreadId,
    startedAt: "2026-12-24T00:00:00.000Z",
    ...fields,
  }) as OrchestrationV2Run;

/** The owner's own turn, then group request d1's turn that left work running. */
const runs = [
  run({ ordinal: 1, originClientSessionId: AuthSessionId.make("session-phone") }),
  run({
    ordinal: 2,
    actingAccountId: "alice" as never,
    runtimeModeCeiling: "approval-required",
    originBotDeliveryId: "d1",
    botDeliveryId: "d1",
    unattended: true,
  }),
];
const ownerTurnOnly = runs.slice(0, 1);

const wake = (delegatedCompletion?: unknown, onRuns: ReadonlyArray<OrchestrationV2Run> = runs) =>
  FwaiFields.wakeFields(
    {
      threadId: sideChat,
      providerThreadId,
      ...(delegatedCompletion === undefined ? {} : { delegatedCompletion }),
    },
    onRuns,
  );

let unregister: (() => void) | undefined;
afterEach(() => {
  unregister?.();
  unregister = undefined;
});

describe("a provider's own wake-up", () => {
  it("is the waiting group request's turn in its side chat", () => {
    unregister = registerWakeDeliveryResolver((thread) => (thread === sideChat ? "d1" : undefined));
    assert.deepStrictEqual(wake(), {
      actingAccountId: "alice",
      runtimeModeCeiling: "approval-required",
      originBotDeliveryId: "d1",
      botDeliveryId: "d1",
      unattended: true,
    });
  });

  it("a task's completion names its parent run, so it is never stamped", () => {
    unregister = registerWakeDeliveryResolver(() => "d1");
    const completion = wake({ parentRunId: "run-2" }, ownerTurnOnly);
    assert.deepStrictEqual(
      completion,
      FwaiFields.wakeOriginClientFields(ownerTurnOnly, providerThreadId),
    );
    assert.notProperty(completion, "botDeliveryId");
  });

  it("borrows the owner turn's client when no request waits, or the waiting one has no run here", () => {
    const fallback = {
      originClientSessionId: "session-phone",
      inheritedOriginClient: true,
    };
    assert.deepStrictEqual(wake(undefined, ownerTurnOnly), fallback);
    unregister = registerWakeDeliveryResolver(() => "d-elsewhere");
    assert.deepStrictEqual(wake(undefined, ownerTurnOnly), fallback);
    unregister();
    unregister = registerWakeDeliveryResolver(() => undefined);
    assert.deepStrictEqual(wake(undefined, ownerTurnOnly), fallback);
  });
});
