import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import type { OrchestrationV2ServerCommand } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as TestClock from "effect/testing/TestClock";

import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import BotJobs from "../../persistence/fwai/Migrations/030_BotJobs.ts";
import { AGENT_WORK } from "../personalAgentPolicy.ts";
import * as PersonalAgentStore from "../PersonalAgentStore.ts";
import { exportWork, importWork } from "./JobMemory.ts";
import { newJob } from "./jobOperations.ts";
import * as JobStore from "./JobStore.ts";
import { makeJobWorld, WINDOW } from "./jobWorld.testkit.ts";

const onServer = <A, E>(
  work: string | null,
  body: (input: {
    readonly sent: ReadonlyArray<OrchestrationV2ServerCommand>;
    readonly read: Effect.Effect<string>;
    readonly write: (text: string) => Effect.Effect<void>;
  }) => Effect.Effect<
    A,
    E,
    | JobStore.JobStore
    | ProjectionStore.ProjectionStoreV2
    | Orchestrator.OrchestratorV2
    | PersonalAgentStore.PersonalAgentStore
    | FileSystem.FileSystem
    | Path.Path
  >,
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "fwai-job-memory-" });
    const file = path.join(directory, "WORK.md");
    const sent: Array<OrchestrationV2ServerCommand> = [];
    const write = (text: string) => Effect.orDie(fileSystem.writeFileString(file, text));
    if (work !== null) yield* write(work);
    return yield* body({
      sent,
      read: Effect.orDie(fileSystem.readFileString(file)),
      write,
    }).pipe(
      Effect.provide(
        JobStore.layer.pipe(
          Layer.provide(Layer.effectDiscard(BotJobs)),
          Layer.provide(NodeSqliteClient.layer({ filename: ":memory:" })),
          Layer.merge(
            Layer.mergeAll(
              PersonalAgentStore.layerMemory({
                ...PersonalAgentStore.EMPTY_PERSONAL_AGENT_CONFIG,
                enabled: true,
                threadId: WINDOW,
                directory,
              }),
              Layer.succeed(ProjectionStore.ProjectionStoreV2, {
                getThreadRecords: () => Effect.succeed({ subagents: [] }),
              } as unknown as ProjectionStore.ProjectionStoreV2["Service"]),
              Layer.succeed(Orchestrator.OrchestratorV2, {
                dispatch: (command: OrchestrationV2ServerCommand) =>
                  Effect.sync(() => void sent.push(command)),
              } as unknown as Orchestrator.OrchestratorV2["Service"]),
            ),
          ),
        ),
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

const NOTES = "# Work\n\n## Billing export\nWaits for Ann.\n";

describe("WORK.md", () => {
  it.effect("is handed to the Bot once, unchanged, and only when it holds work", () =>
    Effect.gen(function* () {
      yield* onServer(NOTES, ({ sent, read }) =>
        Effect.gen(function* () {
          yield* importWork();
          yield* importWork();
          assert.lengthOf(sent, 1);
          assert.equal(yield* read, NOTES);
        }),
      );
      for (const nothing of [AGENT_WORK, " \n\n", null]) {
        yield* onServer(nothing, ({ sent }) =>
          Effect.map(importWork(), () => assert.isEmpty(sent)),
        );
      }
    }),
  );

  it.effect("gets the open jobs when jobs are off, once, and loses nothing written since", () =>
    onServer(NOTES, ({ read, write }) =>
      Effect.gen(function* () {
        const store = yield* JobStore.JobStore;
        yield* exportWork();
        assert.equal(yield* read, NOTES);
        const open = (id: string, name: string) =>
          store.save({
            creates: [
              {
                detail: newJob({ name, result: "快", conditions: ["不再卡"], now: 0 }),
                op: { id, kind: "open", actor: "bot", at: 0 },
              },
            ],
          });
        yield* open("a", "结账变快");
        yield* exportWork();
        const first = yield* read;
        assert.isTrue(first.startsWith(NOTES.trimEnd()));
        assert.include(first, "### J1 结账变快");
        const edited = `${first}\nAnn answered.\n`;
        yield* write(edited);
        yield* exportWork();
        assert.equal(yield* read, edited);
        yield* open("b", "店名改对");
        yield* exportWork();
        const second = yield* read;
        assert.isTrue(second.startsWith(edited.trimEnd()));
        assert.include(second, "### J2 店名改对");
      }),
    ),
  );
});

const openJob = (id: string) =>
  Effect.flatMap(JobStore.JobStore, (store) =>
    store.save({
      creates: [
        {
          detail: newJob({ name: "结账变快", result: "快", now: 0 }),
          op: { id, kind: "open", actor: "bot", at: 0 },
        },
      ],
    }),
  );

describe("a WORK.md that cannot be read now", () => {
  it.effect("is neither written over nor taken for one without work", () =>
    onServer(NOTES, ({ sent, read }) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const denied = Effect.provideService(FileSystem.FileSystem, {
          ...fileSystem,
          readFileString: (file) =>
            Effect.fail(
              PlatformError.systemError({
                _tag: "PermissionDenied",
                module: "FileSystem",
                method: "readFileString",
                pathOrDescriptor: file,
              }),
            ),
        });
        yield* openJob("a");
        assert.equal((yield* Effect.exit(denied(exportWork())))._tag, "Failure");
        assert.equal(yield* read, NOTES);
        assert.equal((yield* Effect.exit(denied(importWork())))._tag, "Failure");
        assert.isEmpty(sent);
        // Readable again, it is moved over after all.
        yield* importWork();
        assert.lengthOf(sent, 1);
        yield* exportWork();
        assert.isTrue((yield* read).startsWith(NOTES));
      }),
    ),
  );

  it.effect("and one that is not there gets the open jobs", () =>
    onServer(null, ({ read }) =>
      Effect.gen(function* () {
        yield* openJob("a");
        yield* exportWork();
        assert.include(yield* read, "### J1 结账变快");
      }),
    ),
  );

  it.effect(
    "keeps every byte that was there, and a section cut off by a crash is written again",
    () =>
      onServer("# Work\nno newline at the end  ", ({ read, write }) =>
        Effect.gen(function* () {
          yield* openJob("a");
          yield* exportWork();
          const whole = yield* read;
          assert.isTrue(whole.startsWith("# Work\nno newline at the end  \n\n<!--"));
          yield* exportWork();
          assert.equal(yield* read, whole);
          const cut = whole.slice(0, whole.indexOf("- Goal"));
          yield* write(cut);
          yield* exportWork();
          assert.isTrue((yield* read).startsWith(cut));
          assert.lengthOf((yield* read).match(/- Goal/gu) ?? [], 1);
        }),
      ),
  );
});

describe("searching ended jobs", () => {
  it.effect("finds them by other words for the same thing, a month back unless told more", () =>
    Effect.gen(function* () {
      const world = yield* makeJobWorld;
      const finish = Effect.fnUntraced(function* (
        id: string,
        name: string,
        aliases: ReadonlyArray<string>,
      ) {
        const { child } = yield* world.delegate(WINDOW, name, { name, result: name, aliases });
        yield* world.end(child);
        yield* world.apply([{ op: "close", job: id, text: "好了" }]);
      });
      yield* finish("J1", "登录页改版", ["sign-in"]);
      yield* TestClock.adjust(Duration.days(60));
      yield* finish("J2", "结账变快", ["付款页", "下单慢", "checkout slow"]);
      yield* finish("J3", "导出按钮", ["csv", "下载表格"]);
      const find = (...terms: ReadonlyArray<string>) => world.jobs().find({ terms });
      assert.match(yield* find("付款", "转圈", "payment"), /ended[^\n]*:\nJ2 /u);
      assert.match(yield* find("CSV"), /ended[^\n]*:\nJ3 /u);
      // More words found comes first.
      assert.match(yield* find("好了", "checkout", "下单"), /ended[^\n]*:\nJ2 [^\n]*\nJ3 /u);
      const missed = yield* find("登录");
      assert.match(missed, /^Nothing in/u);
      assert.include(missed, "J2 结账变快");
      assert.include(yield* world.jobs().find({ terms: ["登录"], all: true }), "J1 登录页改版");
    }),
  );
});
