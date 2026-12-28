import { expect, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { agentRequestThreadCall } from "./agentRequestThreadGate.ts";
import { toolSuccess } from "./collaboratorGate.ts";

const WINDOW = "personal-agent-7d3c1a2e-58a1-4f8e-9c2b-1f0e6a9b4d21";
const REQUEST = "personal-agent-req-areq_1";
const parents: Readonly<Record<string, string | null>> = {
  task: WINDOW,
  subtask: "task",
  plain: null,
  "plain-task": "plain",
};
const projections = Option.some({
  getThreadRecords: (id: ThreadId) =>
    id in parents
      ? Effect.succeed({ thread: { lineage: { parentThreadId: parents[id] } } })
      : Effect.fail("gone"),
} as unknown as ProjectionStore.ProjectionStoreV2["Service"]);

const list = toolSuccess({
  threads: [{ threadId: REQUEST, title: "Request areq_1" }, { threadId: "plain" }],
});
const call = (caller: string, name: string, args: unknown) => {
  let ran = false;
  return agentRequestThreadCall(name, args, caller, projections, () =>
    Effect.sync(() => {
      ran = true;
      return list;
    }),
  ).pipe(Effect.map((result) => ({ ran, result })));
};

it.effect("keeps the agent's window and its tasks out of colleague request threads", () =>
  Effect.gen(function* () {
    for (const caller of [WINDOW, "task", "subtask", "unreadable"]) {
      for (const [name, args] of [
        ["t3_thread_read", { threadId: REQUEST }],
        ["t3_thread_wait", { threadIds: ["plain", REQUEST] }],
        ["any_tool", { nested: [{ targetThreadId: ` ${REQUEST} ` }] }],
      ] as const) {
        const { ran, result } = yield* call(caller, name, args);
        expect(ran, `${caller} ${name}`).toBe(false);
        expect(result.isError).toBe(true);
      }
      const { result } = yield* call(caller, "t3_thread_list", {});
      expect(result.structuredContent, caller).toEqual({ threads: [{ threadId: "plain" }] });
      expect(JSON.stringify(result.content)).not.toContain(REQUEST);
    }
    for (const caller of ["plain", "plain-task"]) {
      expect((yield* call(caller, "t3_thread_read", { threadId: REQUEST })).ran).toBe(true);
      expect((yield* call(caller, "t3_thread_search", { query: "x" })).result).toBe(list);
    }
  }),
);
