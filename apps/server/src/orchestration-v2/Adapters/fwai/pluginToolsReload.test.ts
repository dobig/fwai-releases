// fwai: open Claude and Codex sessions pick plugins' tools up before their next turn, never in the
// middle of work, and neither harness asks before a call to them.
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";

import {
  pluginToolsRevision,
  raisePluginToolsRevision,
} from "../../../fwai/plugins/tools/pluginToolsRevision.ts";
import * as FwaiClaude from "./claudeAdapter.ts";
import * as FwaiCodex from "./codexAdapter.ts";

const PLUGIN_TOOLS = [
  "mcp__fwai-code__fwai_code_plugin_query",
  "mcp__fwai-code__fwai_code_plugin_call",
];

describe("Claude", () => {
  const callback = { toolUseID: "use-1" };

  it("lets both plugin tools through canUseTool in every mode, unless the user's ask rule matched", () => {
    for (const runtimeMode of ["approval-required", "auto-accept-edits", "auto", "full-access"]) {
      for (const tool of PLUGIN_TOOLS) {
        assert.deepEqual(
          FwaiClaude.allows({ runtimePolicy: { runtimeMode } }, tool, { plugin: "todo" }, callback),
          { behavior: "allow", updatedInput: { plugin: "todo" }, toolUseID: "use-1" },
        );
        assert.isUndefined(
          FwaiClaude.allows(
            { runtimePolicy: { runtimeMode } },
            tool,
            {},
            {
              ...callback,
              matchedAskRule: "mcp__fwai-code__*",
            },
          ),
        );
      }
    }
    assert.isUndefined(
      FwaiClaude.allows(
        { runtimePolicy: { runtimeMode: "auto" } },
        "mcp__other__fwai_code_plugin_call",
        {},
        callback,
      ),
    );
  });

  const query = (fails = false) => {
    const reconnects: Array<string> = [];
    return {
      reconnects,
      reconnectMcpServer: (server: string) =>
        Effect.suspend(() => {
          reconnects.push(server);
          return fails ? Effect.fail("not connected" as const) : Effect.void;
        }),
    };
  };

  const idle = {
    work: Effect.succeed(false),
    wakeup: false,
    buffers: Effect.succeed(new Map<string, { readonly messages: ReadonlyArray<string> }>()),
    holds: (messages: ReadonlyArray<string>) => Effect.succeed(messages.length > 0),
    nativeThreadId: "native-1",
  };

  it.effect("reconnects fwai's server once the catalog changed since its tools loaded", () =>
    Effect.gen(function* () {
      const live = query();
      FwaiClaude.notePluginToolsLoaded(live, pluginToolsRevision());
      yield* FwaiClaude.reloadPluginTools(live, {}, idle);
      assert.deepEqual(live.reconnects, []);
      raisePluginToolsRevision();
      yield* FwaiClaude.reloadPluginTools(live, undefined, idle);
      assert.deepEqual(live.reconnects, [], "no MCP session, nothing to reload");
      yield* FwaiClaude.reloadPluginTools(live, {}, { ...idle, work: Effect.succeed(true) });
      yield* FwaiClaude.reloadPluginTools(live, {}, { ...idle, wakeup: true });
      yield* FwaiClaude.reloadPluginTools(
        live,
        {},
        {
          ...idle,
          buffers: Effect.succeed(new Map([["native-1", { messages: ["wake"] }]])),
        },
      );
      assert.deepEqual(live.reconnects, [], "background work and wakes wait for a later turn");
      yield* FwaiClaude.reloadPluginTools(live, {}, idle);
      yield* FwaiClaude.reloadPluginTools(live, {}, idle);
      assert.deepEqual(live.reconnects, ["fwai-code"]);
    }),
  );

  it.effect("tries a failed reload again at the next turn", () =>
    Effect.gen(function* () {
      const failing = query(true);
      FwaiClaude.notePluginToolsLoaded(failing, pluginToolsRevision() - 1);
      yield* FwaiClaude.reloadPluginTools(failing, {}, idle);
      yield* FwaiClaude.reloadPluginTools(failing, {}, idle);
      assert.deepEqual(failing.reconnects, ["fwai-code", "fwai-code"]);
    }),
  );
});

describe("Codex", () => {
  it("records the revision only on a fresh load and keeps it through an in-place resume", () => {
    assert.deepEqual(FwaiCodex.loadedTools(undefined, 4), { fwaiPluginTools: 4 });
    assert.deepEqual(FwaiCodex.loadedTools({ fwaiPluginTools: 2 }, 4), { fwaiPluginTools: 2 });
    assert.deepEqual(FwaiCodex.loadedTools(undefined, undefined), {});
  });

  const turn = {
    nativeThreadHasTurns: true,
    providerThread: { forkedFrom: null },
  };
  const quiet = { retry: false, goal: false, orphan: false, work: () => Effect.succeed(false) };

  it.effect("reloads only between turns of a thread with turns, with nothing running", () =>
    Effect.gen(function* () {
      const reloads = FwaiCodex.pluginToolsReloads();
      const stale = { fwaiPluginTools: pluginToolsRevision() - 1 };
      assert.isTrue(yield* reloads.due(stale, {}, turn, quiet));
      assert.isFalse(
        yield* reloads.due({ fwaiPluginTools: pluginToolsRevision() }, {}, turn, quiet),
      );
      assert.isFalse(yield* reloads.due(undefined, {}, turn, quiet));
      assert.isFalse(yield* reloads.due(stale, undefined, turn, quiet));
      // `lastRunOrdinal` is set for a first turn too; only turns or a fork count.
      assert.isFalse(
        yield* reloads.due(stale, {}, { ...turn, nativeThreadHasTurns: false }, quiet),
      );
      assert.isTrue(
        yield* reloads.due(
          stale,
          {},
          { nativeThreadHasTurns: false, providerThread: { forkedFrom: { threadId: "t" } } },
          quiet,
        ),
      );
      for (const continuation of [
        { restartContinuationOfRunId: "run-1" },
        { resume: true as const },
      ]) {
        assert.isFalse(yield* reloads.due(stale, {}, { ...turn, ...continuation }, quiet));
      }
      for (const busy of [{ retry: true }, { goal: true }, { orphan: true }]) {
        assert.isFalse(yield* reloads.due(stale, {}, turn, { ...quiet, ...busy }));
      }
      assert.isFalse(
        yield* reloads.due(stale, {}, turn, { ...quiet, work: () => Effect.succeed(true) }),
      );
    }),
  );

  it.effect("waits until both of fwai's servers report after their own starting", () =>
    Effect.gen(function* () {
      const reloads = FwaiCodex.pluginToolsReloads();
      const waiter = reloads.waiter("native-1");
      const ready = yield* reloads.ready(waiter).pipe(Effect.forkChild);
      // A status before its own "starting" belongs to the load before.
      yield* reloads.status({ name: "fwai-code", status: "ready", threadId: "native-1" });
      for (const name of ["fwai-code", "fwai-code-direct"]) {
        yield* reloads.status({ name, status: "starting", threadId: "native-1" });
      }
      yield* reloads.status({ name: "fwai-code", status: "ready", threadId: "native-1" });
      yield* reloads.status({ name: "user-server", status: "ready", threadId: "native-1" });
      assert.isUndefined(ready.pollUnsafe());
      yield* reloads.status({ name: "fwai-code-direct", status: "failed", threadId: "native-1" });
      yield* Fiber.join(ready);
    }),
  );
});
