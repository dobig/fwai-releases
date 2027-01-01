import { assert, describe, it } from "@effect/vitest";
import { type FwaiJobState, FwaiJobState as State } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

// The clients' own menu: every entry it offers has to work here.
import {
  jobMenu,
  type JobMenuId,
} from "../../../../../packages/client-runtime/src/fwai/botJobs/jobMenu.ts";
import { makeJobWorld, WINDOW } from "./jobWorld.testkit.ts";

/** What the job is once the entry was used. */
const AFTER: Record<JobMenuId, FwaiJobState> = {
  unchain: "running",
  reopen: "running",
  resume: "running",
  stop: "parked",
  park: "parked",
  drop: "dropped",
};

/** J1 in `state`, on a chain with J2, its owner at work where the state allows it. */
const jobIn = Effect.fnUntraced(function* (state: FwaiJobState) {
  const world = yield* makeJobWorld;
  const { child } = yield* world.delegate(WINDOW, "a", { name: "a", result: "a" });
  yield* world.delegate(WINDOW, "b", { name: "b", result: "b" });
  yield* world.apply([{ op: "chain", job: "J1", to: "J2" }]);
  switch (state) {
    case "waiting_for_user":
      yield* world.apply([{ op: "ask", job: "J1", text: "哪个？" }]);
      break;
    case "error":
      yield* world.end(child, "failed");
      break;
    case "external":
      yield* world.end(child);
      yield* world.apply([{ op: "wait", job: "J1", until: "2099-01-01" }]);
      break;
    case "done":
    case "parked":
    case "dropped":
      yield* world.act("J1", { type: "close", as: state });
      break;
    case "running":
      break;
  }
  return world;
});

describe("what the menu of a job offers", () => {
  it.effect.each(State.literals)("works while the job is %s", (state) =>
    Effect.gen(function* () {
      const { job } = yield* (yield* jobIn(state)).feed().get("J1");
      assert.equal(job.state, state);
      const offered = jobMenu(job);
      assert.isNotEmpty(offered);
      for (const { id, action } of offered) {
        const world = yield* jobIn(state);
        const { job: after } = yield* world.act("J1", action);
        assert.equal(after.state, id === "unchain" ? state : AFTER[id], id);
      }
    }),
  );
});
