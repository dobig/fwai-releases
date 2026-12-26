// oxlint-disable effecttsgo/node-builtin-import -- Executes the shipped Pi extension at its native JavaScript boundary.
// fwai: Pi runs the two plugin tools without asking, only on our own bridge, and its bridge lists
// fwai's tools again before a turn, dropping vanished ones and activating new direct ones.
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeVM from "node:vm";

import { assert, describe, it } from "@effect/vitest";

import { FWAI_PI_PLUGIN_TOOLS_SOURCE } from "./fwaiPluginToolsSource.ts";
import { PI_T3_MCP_EXTENSION_SOURCE } from "./mcpExtensionSource.ts";

const EXTENSION_PATH = "/fixture/pi-t3-extension.ts";

type ToolCallHook = (
  event: { toolName: string; input: unknown },
  ctx: { signal: AbortSignal; ui: { confirm: (title: string) => Promise<boolean> } },
) => Promise<{ block: true; reason: string } | undefined>;

const bridge = async (runtimeMode: string, owner: string) => {
  let toolCall: ToolCallHook | undefined;
  const source = NodeModule.stripTypeScriptTypes(
    PI_T3_MCP_EXTENSION_SOURCE.replace(/^import .*;$/gm, "").replace(
      "export default async function",
      "async function",
    ),
  );
  await NodeVM.runInNewContext(`${source}\nt3McpExtension(pi)`, {
    process: { env: { T3_PI_RUNTIME_MODE: runtimeMode, T3_PI_MCP_EXTENSION_PATH: EXTENSION_PATH } },
    NodePath,
    pi: {
      on: (name: string, handler: ToolCallHook) => {
        if (name === "tool_call") toolCall = handler;
      },
      registerCommand: () => {},
      getAllTools: () =>
        ["mcp__t3-code__", "mcp__t3_code__"].flatMap((prefix) =>
          ["fwai_code_plugin_call", "fwai_code_plugin_query", "fwai_code_thread_send"].map(
            (tool) => ({ name: prefix + tool, sourceInfo: { path: owner } }),
          ),
        ),
    },
  });
  const asked: Array<string> = [];
  const ctx = {
    signal: new AbortController().signal,
    ui: {
      confirm: async (title: string) => {
        asked.push(title);
        return false;
      },
    },
  };
  return { call: (toolName: string) => toolCall!({ toolName, input: {} }, ctx), asked };
};

describe("Pi and plugins' tools", () => {
  it("runs both plugin tools unasked in supervised and auto modes, under both prefixes", async () => {
    for (const mode of ["approval-required", "auto-accept-edits", "auto"]) {
      const { call, asked } = await bridge(mode, EXTENSION_PATH);
      for (const name of [
        "mcp__t3-code__fwai_code_plugin_call",
        "mcp__t3-code__fwai_code_plugin_query",
        "mcp__t3_code__fwai_code_plugin_call",
      ]) {
        assert.isUndefined(await call(name), `${mode} ${name}`);
      }
      assert.deepEqual(asked, [], mode);
      assert.strictEqual((await call("mcp__t3-code__fwai_code_thread_send"))?.block, true);
      assert.deepEqual(asked, ["Allow mcp__t3-code__fwai_code_thread_send?"]);
    }
  });

  it("asks when another extension owns the name", async () => {
    const { call, asked } = await bridge("approval-required", "/extensions/impostor.ts");
    assert.strictEqual((await call("mcp__t3-code__fwai_code_plugin_call"))?.block, true);
    assert.deepEqual(asked, ["Allow mcp__t3-code__fwai_code_plugin_call?"]);
  });

  it("says which active tools to drop and add once the list changed, and nothing otherwise", () => {
    const { fwaiRelisted } = NodeVM.runInNewContext(
      `${NodeModule.stripTypeScriptTypes(FWAI_PI_PLUGIN_TOOLS_SOURCE)}\n({ fwaiRelisted })`,
    ) as {
      fwaiRelisted: (
        previous: ReadonlyArray<{ name: string; description?: string }>,
        next: ReadonlyArray<{ name: string; description?: string }>,
        publicPrefix: string,
        aliasPrefix: string,
        directTools: ReadonlySet<string>,
      ) => { active: (current: ReadonlyArray<string>) => Array<string> } | undefined;
    };
    const direct = new Set(["delegate_task", "fwai_code_plugin_call", "fwai_code_plugin_query"]);
    const before = [
      { name: "delegate_task" },
      { name: "fwai_code_plugin_query", description: "a" },
    ];
    assert.isUndefined(fwaiRelisted(before, before, "mcp__t3-code__", "mcp__t3_code__", direct));
    const changed = fwaiRelisted(
      before,
      [{ name: "delegate_task" }, { name: "fwai_code_plugin_call", description: "b" }],
      "mcp__t3-code__",
      "mcp__t3_code__",
      direct,
    );
    assert.deepEqual(
      [
        ...changed!.active([
          "read",
          "mcp__t3-code__delegate_task",
          "mcp__t3-code__fwai_code_plugin_query",
          "mcp__t3_code__fwai_code_plugin_query",
        ]),
      ],
      ["read", "mcp__t3-code__delegate_task", "mcp__t3-code__fwai_code_plugin_call"],
    );
    const reworded = fwaiRelisted(
      before,
      [{ name: "delegate_task" }, { name: "fwai_code_plugin_query", description: "new" }],
      "mcp__t3-code__",
      "mcp__t3_code__",
      direct,
    );
    assert.deepEqual([...reworded!.active(["read"])], ["read"]);
  });
});
