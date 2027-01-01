import { assert, describe, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as LinkTurnContext from "../../link/LinkTurnContext.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as PersonalAgentService from "../PersonalAgentService.ts";
import { agentWindowInstructions } from "../agentWindowInstructions.ts";
import { AGENT_WINDOW_JOB_INSTRUCTIONS } from "./jobInstructions.ts";
import { type JobDetail, newItem, withItem, withJob } from "./jobModel.ts";
import { newJob } from "./jobOperations.ts";
import * as JobService from "./JobService.ts";
import { jobsGoLive } from "./jobsLive.ts";
import { JOB_LIST_MAX_BYTES, jobList } from "./jobText.ts";
import * as JobAsks from "./JobAsks.ts";
import * as JobTurnContext from "./JobTurnContext.ts";
import { makeJobWorld, WINDOW } from "./jobWorld.testkit.ts";

const bytes = (text: string) => Buffer.byteLength(text, "utf8");

const job = (id: number, state: JobDetail["job"]["state"]): JobDetail => {
  const made = newJob({
    name: `第 ${id} 件事：把结账页面改快一点`,
    result: "结账页面不再需要等十几秒，手机和电脑都一样，出错时有提示",
    conditions: ["合入且检查通过"],
    now: 0,
  });
  const waiting = withItem(
    made,
    newItem(
      "question",
      `q${id}`,
      "open",
      { text: "加缓存还是改查询？", options: [], source: "ask" },
      0,
    ),
  );
  return withJob(state === "waiting_for_user" ? waiting : made, {
    id,
    state,
    judgment: state === "parked" ? "parked" : "open",
    reason: "加缓存还是改查询？",
    waitingSince: state === "waiting_for_user" ? 0 : null,
  });
};

describe("the list of jobs", () => {
  it("stays under its size with many jobs, and keeps every one that waits for the user", () => {
    const states = ["running", "external", "waiting_for_user", "parked"] as const;
    const jobs = Array.from({ length: 80 }, (_, index) => job(index + 1, states[index % 4]!));
    const text = jobList(jobs, [], 418, 7_200_000);
    assert.isAtMost(bytes(text), JOB_LIST_MAX_BYTES);
    for (const { job: entry } of jobs) {
      if (entry.state === "waiting_for_user") assert.include(text, `J${entry.id} `);
    }
    assert.match(text, /\d+ more: read them/u);
  });

  it("has rules that fit, like the window's own, under what Codex takes of one entry", () => {
    const off = jobsGoLive();
    for (const toolSearch of [false, true]) {
      const rules = agentWindowInstructions(WINDOW, { toolSearch })!;
      assert.isBelow(bytes(rules), 4_000);
      assert.notInclude(rules, "WORK.md");
    }
    off();
    assert.isBelow(bytes(AGENT_WINDOW_JOB_INSTRUCTIONS), 4_000);
    assert.include(AGENT_WINDOW_JOB_INSTRUCTIONS, "tell your user in that same turn");
    assert.include(AGENT_WINDOW_JOB_INSTRUCTIONS, "Be clear and short");
  });

  it.effect("goes out whole when it changed or the conversation lost it, else as one line", () =>
    Effect.gen(function* () {
      const world = yield* makeJobWorld;
      const context = yield* Layer.build(
        JobTurnContext.layer.pipe(
          Layer.provide(Layer.succeed(JobAsks.JobAsks, world.asks())),
          Layer.provideMerge(LinkTurnContext.layer),
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(JobService.JobService, world.jobs()),
              Layer.succeed(PersonalAgentService.PersonalAgentService, {
                currentWindow: Effect.succeed(WINDOW),
              } as unknown as PersonalAgentService.PersonalAgentService["Service"]),
              Layer.succeed(ProjectionStore.ProjectionStoreV2, {
                getThreadRecords: () =>
                  Effect.sync(() => ({
                    turnItems: world.threads.get(WINDOW)!.items,
                  })),
              } as unknown as ProjectionStore.ProjectionStoreV2["Service"]),
            ),
          ),
        ),
      );
      const { provider } = Context.get(
        context,
        LinkTurnContext.LinkTurnContext,
      ).contributions()[0]!;
      const turn = Effect.fnUntraced(function* (fresh: boolean) {
        const block = yield* provider.forTurn({ threadId: WINDOW, fresh });
        yield* block!.commit;
        return block!.text;
      });
      yield* world.delegate(WINDOW, "a", { name: "结账变快", result: "快" });
      assert.include(yield* turn(true), "J1 结账变快");
      assert.match(yield* turn(false), /^No change/u);
      assert.include(yield* turn(true), "J1 结账变快");
      world.threads.get(WINDOW)!.items.push({ type: "compaction" });
      assert.include(yield* turn(false), "J1 结账变快");
      assert.match(yield* turn(false), /^No change/u);
      yield* world.apply([{ op: "edit", job: "J1", name: "付款变快" }]);
      assert.include(yield* turn(false), "J1 付款变快");
      assert.isNull(
        yield* provider.forTurn({
          threadId: [...world.threads.values()].find(({ parent }) => parent !== null)!.id,
          fresh: true,
        }),
      );
    }),
  );
});
