import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import { ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

import * as ThreadLaunchService from "../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ManagedPolicy from "../../policy/ManagedPolicy.ts";
import * as ManagedProjectFolders from "../../project/ManagedProjectFolders.ts";
import * as Scheduler from "../../scheduling/Scheduler.ts";
import * as SecretRequests from "../../secrets/SecretRequests.ts";
import * as ScheduledTaskService from "../ScheduledTaskService.ts";

// fwai: moved out of upstream's ScheduledTaskService.test.ts when upstream rewrote it.
it.effect("runs a task saved by a collaborator's run as that account every time", () =>
  Effect.gen(function* () {
    const launched = yield* Ref.make<ReadonlyArray<string | undefined>>([]);
    yield* Effect.scoped(
      Effect.gen(function* () {
        const context = yield* Layer.build(
          Layer.provideMerge(
            ScheduledTaskService.layer,
            Layer.mergeAll(
              ManagedPolicy.layerTest(),
              Layer.mock(ThreadLaunchService.ThreadLaunchService)({
                launch: (input) =>
                  Ref.update(launched, (all) => [...all, input.actingAccountId]).pipe(
                    Effect.as({ threadId: ThreadId.make("thread:launched") } as never),
                  ),
              }),
              Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
                namedProjectsRoot: "/projects",
                isScratchProject: () => Effect.succeed(false),
              }),
              Layer.mock(ThreadManagementService.ThreadManagementService)({}),
              Layer.mock(SecretRequests.SecretRequests)({}),
              NodeCrypto.layer,
              Scheduler.layer,
            ),
          ),
        );
        const tasks = Context.get(context, ScheduledTaskService.ScheduledTaskService);
        const input = {
          title: "Nightly",
          prompt: "Run the nightly check",
          enabled: false,
          schedule: { type: "interval", everyMs: 60_000 },
          projectId: ProjectId.make("project:test"),
          workspaceStrategy: { type: "root" },
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
          runtimeMode: "full-access",
          interactionMode: "default",
        } as const;
        const { task } = yield* tasks.upsert(input, { actingAccountId: "gateway-user-1" });
        assert.equal(task.actingAccountId, "gateway-user-1");
        // The owner editing it later does not turn it into the owner's task.
        const edited = yield* tasks.upsert({ ...input, id: task.id, prompt: "Run it again" });
        assert.equal(edited.task.actingAccountId, "gateway-user-1");
        yield* tasks.runNow({ id: task.id });
        yield* tasks.runNow({ id: task.id });
        const owned = yield* tasks.upsert({ ...input, title: "Owner's" });
        assert.isUndefined(owned.task.actingAccountId);
        yield* tasks.runNow({ id: owned.task.id });
      }),
    );
    assert.deepEqual(yield* Ref.get(launched), ["gateway-user-1", "gateway-user-1", undefined]);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
