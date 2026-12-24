import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  type OrchestrationV2Run,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import type * as McpInvocationContext from "../McpInvocationContext.ts";
import {
  BOUND_THREAD_REFUSAL,
  hardRuleRefusal,
  MERGE_BACK_REFUSAL,
  mayRequestPermission,
} from "./groupChatHardRules.ts";

// What a group chat request's work may never do, whatever the bot's owner approves.

const bound = ThreadId.make("thread-bound");
const sideChat = ThreadId.make("thread-side-chat");
const launched = ThreadId.make("thread-launched");
const ownersOther = ThreadId.make("thread-owners-other");
const projectId = ProjectId.make("project-bot");
const deliveryId = "delivery-1";

const run = (
  ordinal: number,
  fields: Partial<Pick<OrchestrationV2Run, "originBotDeliveryId" | "botDeliveryId">>,
) => ({ id: `run-${ordinal}`, ordinal, ...fields }) as unknown as OrchestrationV2Run;

const otherProject = ProjectId.make("project-other");
const empty = ThreadId.make("thread-owners-empty");

/**
 * Each thread and its runs: the side chat's own, a thread its work launched (which says so), the
 * owner's thread it sent to, and an owner thread with no run that its message would be first in.
 */
const recordsByThread = (fallback: boolean) =>
  new Map<
    ThreadId,
    {
      readonly thread: { readonly originBotDeliveryId?: string };
      readonly runs: ReadonlyArray<OrchestrationV2Run>;
    }
  >([
    [
      bound,
      {
        thread: {},
        runs: [
          run(1, {}),
          ...(fallback
            ? [run(2, { originBotDeliveryId: deliveryId, botDeliveryId: deliveryId })]
            : []),
        ],
      },
    ],
    [
      sideChat,
      {
        thread: {},
        runs: [run(1, { originBotDeliveryId: deliveryId, botDeliveryId: deliveryId })],
      },
    ],
    [
      launched,
      {
        thread: { originBotDeliveryId: deliveryId },
        runs: [run(1, { originBotDeliveryId: deliveryId })],
      },
    ],
    [ownersOther, { thread: {}, runs: [run(1, {}), run(2, { originBotDeliveryId: deliveryId })] }],
    [empty, { thread: {}, runs: [run(1, { originBotDeliveryId: deliveryId })] }],
  ]);

/** Only the bound thread is in the bot's project; any other thread's shell names another. */
const projections = (fallback = false, unreadable = false) =>
  Option.some({
    getThreadRecords: (threadId: ThreadId) =>
      unreadable
        ? Effect.fail({ _tag: "ProjectionStoreV2Error" })
        : Effect.succeed(recordsByThread(fallback).get(threadId) ?? { thread: {}, runs: [] }),
    getThreadShell: (threadId: ThreadId) =>
      Effect.succeed({ projectId: threadId === bound ? projectId : otherProject }),
  } as unknown as ProjectionStore.ProjectionStoreV2["Service"]);

const scopeIn = (threadId: ThreadId): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment"),
  requestNamespace: "session",
  thread: {
    threadId,
    providerSessionId: "session",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(),
  issuedAt: 1,
  fwaiRun: { originBotDeliveryId: deliveryId },
});

const row = { deliveryId, threadId: bound };

const refusal = (name: string, args: Record<string, unknown>, from: ThreadId = sideChat) =>
  hardRuleRefusal(name, args, scopeIn(from), row, projections());

it.effect("its bot's own thread is never archived, unarchived or deleted", () =>
  Effect.gen(function* () {
    for (const action of ["archive", "unarchive", "delete"]) {
      assert.strictEqual(
        yield* refusal("t3_thread_organize", { action, threadId: bound }),
        BOUND_THREAD_REFUSAL,
      );
      // Run in the bound thread, "this thread" is the bound thread.
      assert.strictEqual(
        yield* refusal("t3_thread_organize", { action }, bound),
        BOUND_THREAD_REFUSAL,
      );
      assert.isUndefined(yield* refusal("t3_thread_organize", { action, threadId: launched }));
      // Ids are compared as the tool's schema decodes them, trimmed.
      assert.strictEqual(
        yield* refusal("t3_thread_organize", { action, threadId: `  ${bound} ` }),
        BOUND_THREAD_REFUSAL,
      );
    }
    assert.isUndefined(yield* refusal("t3_thread_organize", { action: "pin", threadId: bound }));
    // Nothing tells the bound thread apart without the delivery.
    assert.strictEqual(
      yield* hardRuleRefusal(
        "t3_thread_organize",
        { action: "archive", threadId: launched },
        scopeIn(sideChat),
        undefined,
        projections(),
      ),
      BOUND_THREAD_REFUSAL,
    );
  }),
);

it.effect("nor is the project its bot's thread is in", () =>
  Effect.gen(function* () {
    assert.strictEqual(yield* refusal("t3_project_delete", { projectId }), BOUND_THREAD_REFUSAL);
    assert.strictEqual(
      yield* refusal("t3_project_delete", { projectId: ` ${projectId}  ` }),
      BOUND_THREAD_REFUSAL,
    );
    assert.isUndefined(yield* refusal("t3_project_delete", { projectId: otherProject }));
  }),
);

it.effect("merge_back reaches only threads its own work opened", () =>
  Effect.gen(function* () {
    const merge = (targetThreadId: ThreadId) =>
      refusal("t3_thread_transfer", { action: "merge_back", threadId: launched, targetThreadId });
    assert.isUndefined(yield* merge(sideChat));
    assert.isUndefined(yield* merge(launched));
    assert.strictEqual(yield* merge(bound), MERGE_BACK_REFUSAL);
    // It only sent the owner's thread a message: that thread did not come of it.
    assert.strictEqual(yield* merge(ownersOther), MERGE_BACK_REFUSAL);
    // An owner thread with no run of its own is not the request's for being messaged first.
    assert.strictEqual(yield* merge(empty), MERGE_BACK_REFUSAL);
    assert.strictEqual(yield* merge(ThreadId.make("thread-unknown")), MERGE_BACK_REFUSAL);
    assert.strictEqual(yield* merge(ThreadId.make(` ${bound} `)), MERGE_BACK_REFUSAL);
    // A thread that cannot be read is no target.
    assert.strictEqual(
      yield* hardRuleRefusal(
        "t3_thread_transfer",
        { action: "merge_back", targetThreadId: launched },
        scopeIn(sideChat),
        row,
        projections(false, true),
      ),
      MERGE_BACK_REFUSAL,
    );
    assert.isUndefined(
      yield* refusal("t3_thread_transfer", { action: "fork", targetThreadId: bound }),
    );
  }),
);

it.effect("it may ask for a permission only from its side chat, never the bound thread", () =>
  Effect.gen(function* () {
    assert.isTrue(yield* mayRequestPermission(row, projections(false)));
    assert.isFalse(yield* mayRequestPermission(row, projections(true)));
    assert.isFalse(yield* mayRequestPermission(undefined, projections(false)));
    assert.isFalse(yield* mayRequestPermission(row, Option.none()));
    // The bound thread's runs cannot be read: it might be the fallback.
    assert.isFalse(yield* mayRequestPermission(row, projections(false, true)));
  }),
);
