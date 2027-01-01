import { assert, describe, it } from "@effect/vitest";
import { ProviderInstanceId, RunId } from "@t3tools/contracts";
import { FWAI_MCP_SERVER_NAME } from "@t3tools/shared/fwaiMcpNames";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import { makeClaudeQueryOptions } from "../../orchestration-v2/Adapters/ClaudeAdapter.ts";
import {
  type CodexRawClient,
  makeCodexLookupHook,
} from "../../orchestration-v2/Adapters/fwai/codexLookupHook.ts";
import { jobsGoLive } from "./jobsLive.ts";
import { jobThreadsAre, turnOver, wroteOn } from "./jobWordsSent.ts";
import {
  checkLookup,
  claimHandover,
  countLookup,
  hasLookupHook,
  LOOKUP_STOPPED,
  replyEnded,
  replyStarted,
} from "./lookupGuard.ts";
import { WINDOW } from "./jobWorld.testkit.ts";

const CWD = "/work/bot";
const live = <A>(body: () => A): A => {
  const off = jobsGoLive();
  try {
    return body();
  } finally {
    off();
  }
};
const reply = (name: string) => {
  const runId = RunId.make(name);
  let id = 0;
  replyStarted(WINDOW, runId);
  return {
    runId,
    call: (tool: string, input: unknown = {}) =>
      checkLookup({ threadId: WINDOW, tool, input, id: `${name}:${(id += 1)}`, cwd: CWD }),
  };
};

describe("the Bot's own lookups in a reply", () => {
  it("run twice; the third is stopped once, and the next reply counts afresh", () => {
    live(() => {
      const first = reply("run-1");
      assert.isNull(first.call("Bash", { command: "git log" }));
      assert.isNull(first.call("Read", { file_path: "/repo/a.ts" }));
      assert.equal(first.call("Grep"), LOOKUP_STOPPED);
      assert.isNull(first.call("Grep"));
      assert.isNull(first.call("Bash", { command: "ls /repo" }));
      // The 30-second reminder has nothing left to say.
      assert.isFalse(claimHandover(first.runId));
      const second = reply("run-2");
      assert.isNull(second.call("Bash"));
      assert.isNull(second.call("Bash"));
      assert.isTrue(claimHandover(second.runId));
      // Reminded already: the stop stays away too.
      assert.isNull(second.call("Bash"));
    });
  });

  it("do not count its own files, fwai's tools, or anything once it handed work over", () => {
    live(() => {
      const own = reply("run-3");
      const free: ReadonlyArray<readonly [string, unknown]> = [
        ["Read", { file_path: `${CWD}/MEMORY.md` }],
        ["Edit", { file_path: `${CWD}/MEMORY.md` }],
        ["Bash", { command: "cat MEMORY.md && sed -n '1,80p' ./WORK.md" }],
        [
          "apply_patch",
          { command: "*** Begin Patch\n*** Update File: MEMORY.md\n@@\n+a\n*** End Patch" },
        ],
        [`mcp__${FWAI_MCP_SERVER_NAME}__fwai_code_job_read`, {}],
        ["ToolSearch", {}],
        ["write_stdin", {}],
      ];
      for (const [tool, input] of free) assert.isNull(own.call(tool, input), tool);
      const lookups: ReadonlyArray<readonly [string, unknown]> = [
        ["Read", { file_path: "/repo/MEMORY.md" }],
        ["Bash", { command: "cat MEMORY.md; git log" }],
      ];
      for (const [tool, input] of lookups) assert.isNull(own.call(tool, input), tool);
      assert.equal(own.call("Bash", { command: "cat MEMORY.md | grep x" }), LOOKUP_STOPPED);

      for (const server of ["fwai-code-direct", "fwai_code", "fwai_code_direct"]) {
        const codex = reply(`run-${server}`);
        assert.isNull(codex.call(`mcp__${server}__delegate_task`));
        for (let index = 0; index < 3; index++) assert.isNull(codex.call("Bash"));
      }
      const busy = reply("run-4");
      assert.isNull(busy.call("Bash"));
      assert.isNull(busy.call(`mcp__${FWAI_MCP_SERVER_NAME}__delegate_task`));
      for (let index = 0; index < 5; index++) assert.isNull(busy.call("Bash"));
    });
  });

  it("count a web search no hook saw, and only in a reply its user started", () => {
    live(() => {
      const searching = reply("run-5");
      countLookup(WINDOW, searching.runId, "search-1");
      countLookup(WINDOW, searching.runId, "search-1");
      countLookup(WINDOW, searching.runId, "search-2");
      assert.equal(searching.call("Bash"), LOOKUP_STOPPED);
      replyEnded(WINDOW, searching.runId);
      // A task's report, a schedule or a restart started the next one: nothing is registered.
      for (let index = 0; index < 5; index++) assert.isNull(searching.call("Bash"));
    });
    const closed = reply("run-6");
    for (let index = 0; index < 5; index++) assert.isNull(closed.call("Bash"));
  });
});

const claudeHooks = (threadId: string, stop = true) =>
  makeClaudeQueryOptions({
    modelSelection: {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      model: "claude-haiku-4-5",
    },
    nativeThreadId: "native",
    fwaiThreadId: threadId,
    resume: false,
    cwd: CWD,
    ...(stop ? { onStop: () => Promise.resolve({}) } : {}),
  }).hooks ?? {};

describe("the provider hooks", () => {
  it.effect("on Claude hold the action of a job's agent until it knows what its user wrote", () =>
    Effect.gen(function* () {
      yield* Effect.acquireRelease(Effect.sync(jobsGoLive), (off) => Effect.sync(off));
      jobThreadsAre((threadId) => threadId === "owner");
      assert.notProperty(claudeHooks("thread-1"), "PreToolUse");
      const ask = claudeHooks("owner").PreToolUse![0]!.hooks[0]!;
      const call = (tool: string) =>
        Effect.promise(() =>
          ask({ hook_event_name: "PreToolUse", tool_name: tool, tool_input: {} } as never, "call", {
            signal: new AbortController().signal,
          }),
        );
      assert.deepEqual(yield* call("Bash"), {});
      wroteOn("owner", "message", "等等，先别合");
      assert.deepEqual(yield* call("Read"), {});
      const held = yield* call("Bash");
      assert.include(JSON.stringify(held), '"permissionDecision":"deny"');
      assert.include(JSON.stringify(held), "等等，先别合");
      turnOver("owner");
      assert.deepEqual(yield* call("Bash"), {});
      // With no sign that it was read, it is not held for good.
      wroteOn("owner", "message", "谢谢");
      for (let index = 0; index < 5; index++) assert.notDeepEqual(yield* call("Bash"), {});
      assert.deepEqual(yield* call("Bash"), {});
    }),
  );

  it.effect("on Claude stop the window's call, never its subagent's, and leave Stop in place", () =>
    Effect.gen(function* () {
      const off = jobsGoLive();
      const hooks = claudeHooks(WINDOW);
      assert.sameMembers(Object.keys(hooks), ["Stop", "PreToolUse"]);
      assert.notProperty(claudeHooks("thread-1"), "PreToolUse");
      assert.sameMembers(Object.keys(claudeHooks(WINDOW, false)), ["PreToolUse"]);
      replyStarted(WINDOW, RunId.make("run-claude"));
      const ask = hooks.PreToolUse![0]!.hooks[0]!;
      const call = (id: string, agent?: string) =>
        Effect.promise(() =>
          ask(
            {
              hook_event_name: "PreToolUse",
              tool_name: "Bash",
              tool_input: { command: "git log" },
              tool_use_id: id,
              cwd: CWD,
              ...(agent === undefined ? {} : { agent_id: agent }),
            } as never,
            id,
            { signal: new AbortController().signal },
          ),
        );
      for (let index = 0; index < 4; index++) assert.deepEqual(yield* call(`s${index}`, "sub"), {});
      assert.deepEqual(yield* call("1"), {});
      assert.deepEqual(yield* call("2"), {});
      const stopped = yield* call("3");
      assert.deepInclude((stopped as { hookSpecificOutput: object }).hookSpecificOutput, {
        permissionDecision: "deny",
        permissionDecisionReason: LOOKUP_STOPPED,
      });
      assert.deepEqual(yield* call("3"), {});
      off();
      assert.notProperty(claudeHooks(WINDOW), "PreToolUse");
    }),
  );

  it.effect("on Codex join the window's launch hooks, trusted by hash, or stay away", () =>
    Effect.gen(function* () {
      const off = jobsGoLive();
      const asked: Array<string> = [];
      const launch = { matcher: "*", hooks: [{ type: "command", command: "mine" }] };
      const codex = (hash: string | null): CodexRawClient => ({
        request: (method) =>
          Effect.sync(() => {
            asked.push(method);
            switch (method) {
              case "config/read":
                return {
                  layers: [
                    { name: { type: "sessionFlags" }, config: { hooks: { PreToolUse: [launch] } } },
                    { name: { type: "user" }, config: { hooks: { PreToolUse: [launch] } } },
                  ],
                };
              case "thread/start":
                return { thread: { id: "probe" } };
              case "hooks/list":
                return {
                  data: [
                    {
                      hooks: [
                        { key: "user:0", currentHash: "x", source: "user", tool: null },
                        ...(hash === null
                          ? []
                          : [
                              {
                                key: "flags:1",
                                currentHash: hash,
                                source: "sessionFlags",
                                tool: "fwai_code_lookup_gate",
                              },
                            ]),
                      ],
                    },
                  ],
                };
              default:
                return {};
            }
          }),
      });
      const hook = yield* makeCodexLookupHook(codex("sha256:1"));
      assert.deepEqual(yield* hook("thread-1", CWD), {});
      assert.isEmpty(asked);
      const { hooks } = (yield* hook(WINDOW, CWD)) as {
        hooks: { PreToolUse: ReadonlyArray<unknown>; state: unknown };
      };
      assert.deepEqual(hooks.PreToolUse[0], launch);
      assert.lengthOf(hooks.PreToolUse, 2);
      assert.deepEqual(hooks.state, { "flags:1": { trusted_hash: "sha256:1" } });
      assert.isTrue(hasLookupHook(WINDOW));
      yield* hook(WINDOW, CWD);
      assert.lengthOf(
        asked.filter((method) => method === "thread/start"),
        1,
      );
      // One that gave no hash is asked again, though not by every start in a row.
      let hash: string | null = null;
      const late = yield* makeCodexLookupHook({
        request: (method, params) => Effect.suspend(() => codex(hash).request(method, params)),
      });
      const starts = () => asked.filter((method) => method === "thread/start").length;
      const before = starts();
      assert.deepEqual(yield* late(WINDOW, CWD), {});
      hash = "sha256:2";
      assert.deepEqual(yield* late(WINDOW, CWD), {});
      assert.equal(starts(), before + 1);
      yield* TestClock.adjust("2 minutes");
      assert.property(yield* late(WINDOW, CWD), "hooks");
      yield* late(WINDOW, CWD);
      assert.equal(starts(), before + 2);
      off();
    }),
  );
});
