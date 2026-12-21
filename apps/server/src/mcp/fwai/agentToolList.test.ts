import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { McpServer } from "effect/ai";

import * as FwaiMcpToolList from "../../../testkit/fwai/FwaiMcpToolList.ts";

// cyrb53: a short fingerprint; any edit to a tool's text or schemas changes it.
const digest = (value: unknown) => {
  const text = JSON.stringify(value);
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    h1 = Math.imul(h1 ^ code, 2654435761);
    h2 = Math.imul(h2 ^ code, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16).padStart(14, "0");
};

// What agents are offered, as they see it: each tool's name and a digest of its description and
// schemas. Source names are not agents' names, so renaming a tool in source must leave this
// unchanged; update it (`vp test run -u`) only with a change to what agents should see.
it.layer(FwaiMcpToolList.layerRegisteredTools)("agent-facing MCP tools", (it) => {
  it.effect("keep their names, descriptions and schemas", () =>
    Effect.gen(function* () {
      const mcp = yield* McpServer.McpServer;
      const listed = mcp.tools.map(
        ({ tool }) =>
          `${tool.name} ${digest([tool.description, tool.inputSchema, tool.outputSchema])}`,
      );
      yield* Effect.promise(() =>
        expect(`${listed.join("\n")}\n`).toMatchFileSnapshot("./__snapshots__/agentToolList.txt"),
      );
    }),
  );
});
