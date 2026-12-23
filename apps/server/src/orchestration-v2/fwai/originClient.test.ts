// fwai: a run remembers the owner session whose message started it, for client actions.
import { assert, it } from "@effect/vitest";
import {
  type AuthAccountPrincipal,
  CommandId,
  MessageId,
  type OrchestrationV2Command,
  type OrchestrationV2Run,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import type * as ProjectionStore from "../ProjectionStore.ts";
import * as FwaiFields from "./fwaiFields.ts";
import { withMessageAuthor } from "./MessageAuthor.ts";
import { makeActingAccounts } from "./OrchestratorFwai.ts";

type Dispatch = Extract<OrchestrationV2Command, { type: "message.dispatch" }>;

const threadId = ThreadId.make("thread:origin");
const owner = { accountId: "owner" } as AuthAccountPrincipal;
const colleague = { accountId: "bob", shareIds: ["share-1"] } as unknown as AuthAccountPrincipal;

const dispatch = (extra: Partial<Dispatch> = {}) =>
  ({
    type: "message.dispatch",
    commandId: CommandId.make("send"),
    messageId: MessageId.make("send"),
    threadId,
    text: "turn the cloud environment on",
    attachments: [],
    createdBy: "user",
    creationSource: "web",
    dispatchMode: { type: "queue_after_active" },
    ...extra,
  }) as Dispatch;

const unusedStore = {
  getThreadRecords: () => Effect.die("unused"),
} as unknown as ProjectionStore.ProjectionStoreV2["Service"];

it("stamps the owner's session on a message, never a claimed one", () => {
  const sent = withMessageAuthor(
    dispatch({ originClientSessionId: "claimed" }),
    owner,
    undefined,
    "session:phone",
  ) as Dispatch;
  assert.strictEqual(sent.originClientSessionId, "session:phone");
  const unsigned = withMessageAuthor(dispatch({ originClientSessionId: "claimed" }), owner);
  assert.strictEqual((unsigned as Dispatch).originClientSessionId, undefined);
  // A collaborator's message borrows no client.
  const shared = withMessageAuthor(dispatch(), colleague, "approval-required", "session:bob");
  assert.strictEqual((shared as Dispatch).originClientSessionId, undefined);
});

it("stamps a new thread's first message too", () => {
  const created = withMessageAuthor(
    {
      type: "thread.create",
      commandId: CommandId.make("create"),
      threadId,
      initialMessage: {
        messageId: MessageId.make("first"),
        text: "hi",
        originClientSessionId: "x",
      },
    } as unknown as OrchestrationV2Command,
    owner,
    undefined,
    "session:laptop",
  ) as Extract<OrchestrationV2Command, { type: "thread.create" }>;
  assert.strictEqual(created.initialMessage?.originClientSessionId, "session:laptop");
});

it.effect("a run takes its message's session, and a continuation keeps its turn's", () =>
  Effect.gen(function* () {
    const { resolveActingAccountId } = makeActingAccounts(unusedStore);
    const started = yield* resolveActingAccountId(
      dispatch({ originClientSessionId: "session:phone" }),
      [],
    );
    assert.deepStrictEqual(FwaiFields.runFields(started), {
      originClientSessionId: "session:phone",
    });
    const turn = {
      id: RunId.make("run:1"),
      threadId,
      originClientSessionId: "session:phone",
    } as unknown as OrchestrationV2Run;
    const continued = yield* resolveActingAccountId(
      dispatch({ createdBy: "system", restartContinuationOfRunId: turn.id }),
      [turn],
    );
    assert.strictEqual(FwaiFields.runFields(continued).originClientSessionId, "session:phone");
  }),
);

it("a launch from the owner's client names its session; a collaborator's names none", () => {
  const input = { initialMessage: { text: "hi", attachments: [] } } as never;
  assert.deepStrictEqual(FwaiFields.launchFields(input, { sessionId: "session:web" }), {
    originClientSessionId: "session:web",
  });
  assert.deepStrictEqual(
    FwaiFields.launchFields(input, { sessionId: "session:bob", principal: colleague }),
    {},
  );
  assert.deepStrictEqual(FwaiFields.launchFields({} as never, { sessionId: "session:web" }), {});
});

it("a delegated child borrows its owner parent's client, never another account's", () => {
  const parent = { originClientSessionId: "session:phone" };
  assert.strictEqual(
    FwaiFields.delegatedRunFields(parent, {}).originClientSessionId,
    "session:phone",
  );
  assert.strictEqual(
    FwaiFields.delegatedRunFields({ ...parent, actingAccountId: "bob" }, {}).originClientSessionId,
    undefined,
  );
  assert.strictEqual(
    FwaiFields.delegatedRunFields(parent, { originBotDeliveryId: "delivery-1" })
      .originClientSessionId,
    undefined,
  );
});

it("a worktree handoff's continuation answers the turn's client", () => {
  const carried = FwaiFields.handoffContinuationFields({
    originClientSessionId: "session:laptop",
  } as OrchestrationV2Run);
  assert.deepStrictEqual(carried, { continuationOriginClientSessionId: "session:laptop" });
  assert.deepStrictEqual(FwaiFields.continuationFields(carried as never), {
    originClientSessionId: "session:laptop",
  });
});
