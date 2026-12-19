// fwai: what an agent turn is told about cloud sync.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  type FwaiSyncBarrierBinding,
  type OrchestrationV2Run,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";

import * as LinkTurnContext from "../../link/LinkTurnContext.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as FwaiSyncBarrier from "./FwaiSyncBarrier.ts";
import * as FwaiSyncTurnContext from "./FwaiSyncTurnContext.ts";

const NOW = DateTime.makeUnsafe("2026-12-13T12:00:00.000Z");

const result = (patch: Partial<FwaiSyncBarrierBinding>): FwaiSyncBarrierBinding => ({
  bindingId: "binding0001",
  remotePath: "/workspace/app",
  outcome: "flushed",
  conflicts: [],
  problems: [],
  lastSeenAt: DateTime.formatIso(NOW),
  error: null,
  ...patch,
});

describe("renderSyncContext", () => {
  it("says nothing when the flush went through and nothing came in", () => {
    assert.isNull(
      FwaiSyncTurnContext.renderSyncContext({
        bindings: [result({})],
        changed: new Map(),
        now: NOW,
      }),
    );
  });

  it("marks a turn whose desktop is offline, with when it was last seen", () => {
    const text = FwaiSyncTurnContext.renderSyncContext({
      bindings: [result({ outcome: "offline", lastSeenAt: "2026-12-13T10:00:00.000Z" })],
      changed: new Map(),
      now: NOW,
    });
    assert.include(text ?? "", "/workspace/app");
    assert.include(text ?? "", "not connected (last seen 2 h ago)");
  });

  it("lists changed files and conflicts up to their caps", () => {
    const paths = Array.from(
      { length: FwaiSyncTurnContext.MAX_LISTED_FILES },
      (_, index) => `f${index}.ts`,
    );
    const conflicts = Array.from({ length: 12 }, (_, index) => ({
      root: `c${index}.md`,
      localChanges: [],
      cloudChanges: [],
    }));
    const text =
      FwaiSyncTurnContext.renderSyncContext({
        bindings: [result({ outcome: "timeout", conflicts })],
        changed: new Map([["binding0001", { paths, total: 25, truncated: false }]]),
        now: NOW,
      }) ?? "";
    assert.include(text, "did not confirm sync in time");
    assert.include(text, "  - f0.ts\n");
    assert.include(text, "…and 5 more");
    assert.include(text, "  - c9.md");
    assert.notInclude(text, "c10.md");
    assert.include(text, "…and 2 more");
  });
});

describe("changedFilesSince", () => {
  it.effect("finds files written after the cut, skipping ignored folders, .git and links", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "fwai-sync-agent-" });
      const write = (relative: string, at: string) =>
        Effect.gen(function* () {
          const file = path.join(root, relative);
          yield* fs.makeDirectory(path.dirname(file), { recursive: true });
          yield* fs.writeFileString(file, relative);
          const time = DateTime.toDateUtc(DateTime.makeUnsafe(at));
          yield* fs.utimes(file, time, time);
        });
      yield* write("old.ts", "2026-12-13T09:00:00Z");
      yield* write("src/new.ts", "2026-12-13T11:00:00Z");
      yield* write("newer.md", "2026-12-13T11:30:00Z");
      yield* write("node_modules/pkg/index.js", "2026-12-13T11:00:00Z");
      yield* write(".git/index", "2026-12-13T11:00:00Z");
      yield* fs.symlink(path.join(root, "src"), path.join(root, "linked"));
      const changed = yield* FwaiSyncTurnContext.changedFilesSince(
        root,
        DateTime.makeUnsafe("2026-12-13T10:00:00Z"),
        new Set(["node_modules"]),
      );
      assert.deepStrictEqual(changed, {
        paths: ["newer.md", "src/new.ts"],
        total: 2,
        truncated: false,
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("the sync block on a turn", () => {
  const threadId = ThreadId.make("thread-sync");
  const message = (text: string): ProviderAdapter.ProviderAdapterTurnMessage =>
    ({ messageId: "message-1", text, attachments: [] }) as never;

  const setup = (outcome: FwaiSyncBarrierBinding["outcome"], root = "/workspace/app") =>
    Effect.gen(function* () {
      const flushes = yield* Ref.make(0);
      const hooked = yield* Ref.make(0);
      const barrier = FwaiSyncBarrier.FwaiSyncBarrier.of({
        connect: () => Effect.die("unused"),
        serve: () => Effect.die("unused") as never,
        reportFlush: () => Effect.void,
        servedBy: () => Effect.succeed(null),
        list: Effect.succeed([]),
        bindingsFor: (cwd) =>
          Effect.succeed(
            FwaiSyncBarrier.coversPath(root, cwd)
              ? [
                  {
                    registration: { bindingId: "binding0001", remotePath: root, ignores: [] },
                    sessionId: "session-desktop",
                    lastSeenAt: NOW,
                    online: outcome !== "offline",
                  },
                ]
              : [],
          ),
        flush: () =>
          Ref.update(flushes, (n) => n + 1).pipe(
            Effect.as([result({ outcome, remotePath: root })]),
          ),
      });
      const context = yield* LinkTurnContext.LinkTurnContext;
      yield* FwaiSyncTurnContext.make.pipe(
        Effect.provideService(FwaiSyncBarrier.FwaiSyncBarrier, barrier),
        Effect.provideService(
          Orchestrator.OrchestratorV2,
          Orchestrator.OrchestratorV2.of({
            getThreadRecords: () =>
              Effect.succeed({
                runs: [{ id: RunId.make("run-1"), completedAt: NOW } as OrchestrationV2Run],
              }),
          } as never),
        ),
        Effect.provideService(FwaiSyncTurnContext.FwaiSyncTurnHooks, {
          beforeAgentTurn: () => Ref.update(hooked, (n) => n + 1),
        }),
      );
      const turn = (input: { text: string; cwd: string; driver?: string; runId?: string }) =>
        LinkTurnContext.forProviderTurn(
          context,
          {
            session: { driver: input.driver ?? "claudeAgent" },
            run: { id: RunId.make(input.runId ?? "run-1"), threadId },
            runtimePolicy: { cwd: input.cwd },
            message: message(input.text),
          },
          [],
        );
      return { flushes, hooked, turn };
    }).pipe(Effect.provide(Layer.merge(LinkTurnContext.layer, NodeServices.layer)));

  it.effect("flushes first and leads the prompt with the offline note", () =>
    Effect.gen(function* () {
      const { flushes, hooked, turn } = yield* setup("offline");
      const started = yield* turn({ text: "fix it", cwd: "/workspace/app/src" });
      assert.strictEqual(yield* Ref.get(flushes), 1);
      assert.strictEqual(yield* Ref.get(hooked), 1);
      assert.match(started.message.text, /^<fwai_sync_context>\n.*not connected/s);
      assert.isTrue(started.message.text.endsWith("</fwai_sync_context>\n\nfix it"));
    }),
  );

  it.effect("hands Codex the note as app context", () =>
    Effect.gen(function* () {
      const { turn } = yield* setup("timeout");
      const started = yield* turn({ text: "fix it", cwd: "/workspace/app", driver: "codex" });
      assert.strictEqual(started.message.text, "fix it");
      assert.deepStrictEqual(
        started.appContext.map((entry) => entry.key),
        ["fwai_sync"],
      );
    }),
  );

  it.effect("still flushes before a slash command, which keeps the prompt clean", () =>
    Effect.gen(function* () {
      const { flushes, turn } = yield* setup("offline");
      const started = yield* turn({ text: "/review", cwd: "/workspace/app" });
      assert.strictEqual(yield* Ref.get(flushes), 1);
      assert.strictEqual(started.message.text, "/review");
    }),
  );

  it.effect("leaves folders that are not synced alone", () =>
    Effect.gen(function* () {
      const { flushes, turn } = yield* setup("offline");
      const started = yield* turn({ text: "fix it", cwd: "/workspace/other" });
      assert.strictEqual(yield* Ref.get(flushes), 0);
      assert.strictEqual(started.message.text, "fix it");
    }),
  );

  it.effect("lists what came in since the thread's previous run ended, once per run", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "fwai-sync-agent-" });
      const touch = (name: string, at: DateTime.Utc) =>
        fs
          .writeFileString(path.join(root, name), name)
          .pipe(
            Effect.andThen(
              fs.utimes(path.join(root, name), DateTime.toDateUtc(at), DateTime.toDateUtc(at)),
            ),
          );
      yield* touch("before.ts", DateTime.subtract(NOW, { minutes: 5 }));
      yield* touch("synced.ts", DateTime.add(NOW, { minutes: 5 }));
      const { turn } = yield* setup("flushed", root);
      // The first turn has no earlier run to look back to.
      const first = yield* turn({ text: "go", cwd: root, runId: "run-1" });
      assert.strictEqual(first.message.text, "go");
      const next = yield* turn({ text: "again", cwd: root, runId: "run-2" });
      assert.include(next.message.text, "Files changed here since your last turn ended");
      assert.include(next.message.text, "  - synced.ts");
      assert.notInclude(next.message.text, "before.ts");
      // A later provider turn of the same run does not repeat it.
      const sameRun = yield* turn({ text: "more", cwd: root, runId: "run-2" });
      assert.strictEqual(sameRun.message.text, "more");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("after a server restart, looks back to the thread's last finished run", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "fwai-sync-agent-" });
      yield* fs.writeFileString(path.join(root, "synced.ts"), "x");
      const later = DateTime.toDateUtc(DateTime.add(NOW, { minutes: 5 }));
      yield* fs.utimes(path.join(root, "synced.ts"), later, later);
      // A fresh context remembers no run; run-1 finished before the restart.
      const { turn } = yield* setup("flushed", root);
      const next = yield* turn({ text: "again", cwd: root, runId: "run-2" });
      assert.include(next.message.text, "  - synced.ts");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
