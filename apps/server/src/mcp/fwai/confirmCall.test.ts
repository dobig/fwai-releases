import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  FWAI_CONFIRM_CARD_SHORT_WAIT_MS,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as FwaiConfirmCards from "../../fwai/confirmCards/FwaiConfirmCards.ts";
import * as McpInvocationContext from "../McpInvocationContext.ts";
import { PENDING_RETRY_TEXT } from "../../fwai/confirmCards/confirmCardText.ts";
import { confirmCall, pendingRetryTextOfCall, withHeldApproval } from "./confirmCall.ts";

// A group run's pull_request_create: the group gate's card, then the push hooks' own card. An ACP
// call told to retry after the second must not meet the first again.
const groupRun: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("environment"),
  requestNamespace: "token",
  thread: {
    threadId: ThreadId.make("chat-bot-delivery-d1"),
    providerSessionId: "token",
    providerInstanceId: ProviderInstanceId.make("fx"),
    subagent: false,
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
  fwaiRun: { originBotDeliveryId: "d1", actingAccountId: "alice" },
};

const outer = { tool: "pull_request_create", args: { title: "x" }, hold: true };
const hooks = { tool: "pull_request_create", args: { state: "hooks-1" }, permissions: [] };

/** The owner approves the next card to open. */
const approveNext = (cards: FwaiConfirmCards.FwaiConfirmCards["Service"]) =>
  cards.changes.pipe(
    Stream.filter((snapshot) => snapshot.cards.length > 0),
    Stream.runHead,
    Effect.flatMap((snapshot) =>
      snapshot._tag === "Some"
        ? cards.answer({}, { cardId: snapshot.value.cards[0]!.cardId, decision: "approve" })
        : Effect.void,
    ),
  );

it.effect("an approved gate card holds while the call's own card waits for a retry", () =>
  Effect.gen(function* () {
    const cards = yield* FwaiConfirmCards.FwaiConfirmCards;
    // First try: the owner approves the gate's card in time; the hooks' card outlasts the wait.
    const gate = yield* confirmCall(outer).pipe(Effect.forkChild);
    yield* approveNext(cards);
    expect(yield* Fiber.join(gate)).toBe("approved");
    const first = yield* withHeldApproval(outer, confirmCall(hooks)).pipe(Effect.forkChild);
    yield* cards.changes.pipe(
      Stream.filter((snapshot) => snapshot.cards.length > 0),
      Stream.runHead,
    );
    yield* TestClock.adjust(FWAI_CONFIRM_CARD_SHORT_WAIT_MS);
    expect(yield* Fiber.join(first)).toBe("pending_retry");
    expect(yield* cards.pending).toHaveLength(1);
    // The retry passes the gate unasked: one card is open, the hooks' one.
    expect(yield* confirmCall(outer)).toBe("approved");
    expect(yield* cards.pending).toHaveLength(1);
    yield* cards.answer({}, { cardId: (yield* cards.pending)[0]!.cardId, decision: "approve" });
    expect(yield* withHeldApproval(outer, confirmCall(hooks))).toBe("approved");
    // The call went through, so the gate's approval is used up: the next one asks again.
    const next = yield* confirmCall(outer).pipe(Effect.forkChild);
    yield* cards.changes.pipe(
      Stream.filter((snapshot) => snapshot.cards.length > 0),
      Stream.runHead,
    );
    yield* TestClock.adjust(FWAI_CONFIRM_CARD_SHORT_WAIT_MS);
    expect(yield* Fiber.join(next)).toBe("pending_retry");
  }).pipe(
    Effect.provideService(McpInvocationContext.McpInvocationContext, groupRun),
    Effect.provide(FwaiConfirmCards.layer),
  ),
);

it.effect("a group run waiting on its push hooks card is told to keep the request open", () =>
  Effect.gen(function* () {
    const group = yield* pendingRetryTextOfCall.pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, groupRun),
    );
    expect(group).toContain("call this same tool again now with exactly the same arguments");
    expect(group).toContain("Do not reply to the group or end this request");
    const { fwaiRun: _run, ...ownRun } = groupRun;
    expect(
      yield* pendingRetryTextOfCall.pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, ownRun),
      ),
    ).toBe(PENDING_RETRY_TEXT);
  }),
);
