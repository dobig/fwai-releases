// fwai: a colleague's work thread its owner shared: what it may do stays the owner's to answer,
// and a collaborator's text is never started ahead of what waits in its queue.
import { assert, it } from "@effect/vitest";
import {
  ORCHESTRATION_V2_WS_METHODS,
  ThreadId,
  ThreadShareId,
  type AuthAccountPrincipal,
  type ThreadShare,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ThreadAccessPolicy from "./ThreadAccessPolicy.ts";

const share: ThreadShare = {
  id: ThreadShareId.make("share:bob"),
  target: { kind: "account", id: "bob", label: "bob" },
  role: "collaborator",
  requireApproval: false,
  status: "active",
  grantedAt: "2026-11-11T00:00:00.000Z",
};
const bob: AuthAccountPrincipal = { accountId: "bob", organization: null, shareIds: [share.id] };

const PLAIN = ThreadId.make("thread:plain");
const WORK = ThreadId.make("personal-agent-work-areq_1");
const LAUNCHED = ThreadId.make("thread:launched-by-the-work");

const allowed = (
  threadId: ThreadId,
  command: Record<string, unknown>,
  queuedFor: ReadonlyArray<string | undefined>,
) => {
  const runs = [
    { id: "run:bob", status: "queued", userMessageId: "m", actingAccountId: "bob" },
    ...queuedFor.map((actingAccountId, index) => ({
      id: `run:${index}`,
      status: "queued",
      userMessageId: "other",
      actingAccountId,
    })),
  ];
  const projections = {
    getThreadRecords: (id: ThreadId) =>
      Effect.succeed({
        thread: {
          id,
          deletedAt: null,
          shares: [share],
          ...(id === LAUNCHED ? { originAgentRequestId: "areq_1" } : {}),
        },
        runs,
        messages: [{ id: "m", authorAccountId: "bob" }],
      }),
    getRuntimeResponseContext: () =>
      Effect.succeed({
        request: { id: "r", kind: "command" },
        node: { id: "n", runId: "run:bob" },
      }),
  } as unknown as ProjectionStore.ProjectionStoreV2["Service"];
  return Effect.flatMap(ThreadAccessPolicy.ThreadAccessPolicy, (policy) =>
    policy.authorizeCall(bob, ORCHESTRATION_V2_WS_METHODS.dispatchCommand, {
      threadId,
      ...command,
    }),
  ).pipe(
    Effect.exit,
    Effect.map(Exit.isSuccess),
    Effect.provide(
      ThreadAccessPolicy.layer.pipe(
        Layer.provide(SqlitePersistence.layerMemory),
        Layer.provide(
          Layer.succeed(ProjectStore.ProjectStoreV2, {} as ProjectStore.ProjectStoreV2["Service"]),
        ),
        Layer.provide(Layer.succeed(ProjectionStore.ProjectionStoreV2, projections)),
      ),
    ),
  );
};

it.effect("a collaborator answers nothing in a thread that works for a colleague's request", () =>
  Effect.gen(function* () {
    const answer = { type: "runtime-request.respond", requestId: "r" };
    assert.isTrue(yield* allowed(PLAIN, answer, []));
    assert.isFalse(yield* allowed(WORK, answer, []));
    assert.isFalse(yield* allowed(LAUNCHED, answer, []));
  }),
);

it.effect("nor starts a message there while someone else's waits", () =>
  Effect.gen(function* () {
    const start = { type: "queued-run.start", runId: "run:bob" };
    const cancel = { type: "queued-run.cancel", runId: "run:bob" };
    assert.isTrue(yield* allowed(PLAIN, start, [undefined]));
    for (const thread of [WORK, LAUNCHED]) {
      assert.isTrue(yield* allowed(thread, start, ["bob"]));
      assert.isFalse(yield* allowed(thread, start, [undefined]));
      assert.isFalse(yield* allowed(thread, start, ["carol"]));
      assert.isTrue(yield* allowed(thread, cancel, [undefined]));
    }
  }),
);
