import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { makeAcpMcpOverAcpBridge } from "./mcpOverAcpBridge.ts";

describe("fwai AcpMcpOverAcpBridge", () => {
  it.effect("connects only to fwai's server id, not upstream's", () =>
    Effect.gen(function* () {
      const bridge = yield* makeAcpMcpOverAcpBridge({
        endpoint: "http://127.0.0.1:1/mcp",
        authorization: "Bearer bridge-test",
        allocateConnectionId: Effect.succeed("connection-1"),
        fetchImplementation: () => Promise.resolve(new Response(null, { status: 202 })),
      });

      expect(yield* bridge.connect({ serverId: "t3-code" }).pipe(Effect.flip)).toMatchObject({
        _tag: "AcpMcpOverAcpError",
      });
      expect((yield* bridge.connect({ serverId: "fwai-code" })).connectionId).toBe("connection-1");
    }),
  );
});
