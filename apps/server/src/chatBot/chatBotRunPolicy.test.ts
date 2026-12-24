import { assert, it } from "@effect/vitest";
import type { ThreadToolOverrides } from "@t3tools/contracts";

import { topicToolOverrides } from "./chatBotRunPolicy.ts";

it("a side chat's MCP servers follow the grant both ways, back to the bound thread's switch", () => {
  const servers = ["github", "linear"];
  // The owner turned linear off on the bound thread, and github on.
  const bound: ThreadToolOverrides = { mcpServers: { github: true, linear: false } };
  const step = (current: ThreadToolOverrides | undefined, granted: ReadonlyArray<string>) =>
    topicToolOverrides(current, bound, servers, new Set(granted)) ?? current;

  const denied = step(undefined, []);
  assert.deepStrictEqual(denied?.mcpServers, { github: false, linear: false });
  // Granted: each takes the bound thread's switch again.
  const granted = step(denied, ["github", "linear"]);
  assert.deepStrictEqual(granted?.mcpServers, { github: true, linear: false });
  // Nothing to change: no command.
  assert.isUndefined(topicToolOverrides(granted, bound, servers, new Set(["github", "linear"])));
  const revoked = step(granted, ["linear"]);
  assert.deepStrictEqual(revoked?.mcpServers, { github: false, linear: false });
  assert.deepStrictEqual(step(revoked, [])?.mcpServers, { github: false, linear: false });
});

it("a granted server the bound thread never switched has no switch of its own", () => {
  const restored = topicToolOverrides(
    { mcpServers: { github: false } },
    undefined,
    ["github"],
    new Set(["github"]),
  );
  assert.deepStrictEqual(restored?.mcpServers, {});
});
