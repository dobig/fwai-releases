import { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { McpSchema, type McpServer } from "effect/ai";

import type * as DelegatedWorktreeReclaim from "../../fwai/delegatedWorktreeReclaim.ts";

const decodeThreadSendTarget = Schema.decodeUnknownOption(Schema.Struct({ threadId: ThreadId }));

/**
 * `t3_thread_send` to a delegated child whose worktree was reclaimed fails with the way on,
 * instead of a turn that cannot find its folder.
 */
export const reclaimedSendGate =
  (reclaim: Option.Option<DelegatedWorktreeReclaim.DelegatedWorktreeReclaim["Service"]>) =>
  <Options extends Parameters<McpServer.McpServer["Service"]["addTool"]>[0]>(
    options: Options,
  ): Options => {
    if (Option.isNone(reclaim) || options.tool.name !== "t3_thread_send") return options;
    return {
      ...options,
      // The tool call's own span covers this check.
      handle: Effect.fnUntraced(function* (payload) {
        const target = decodeThreadSendTarget(payload);
        const refusal = Option.isNone(target)
          ? null
          : yield* reclaim.value.sendRefusal(target.value.threadId);
        if (refusal === null) return yield* options.handle(payload);
        return new McpSchema.CallToolResult({
          isError: true,
          content: [{ type: "text", text: refusal }],
        });
      }),
    };
  };
