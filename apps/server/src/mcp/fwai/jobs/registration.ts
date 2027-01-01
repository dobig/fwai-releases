// fwai: which tools fwai Bot's jobs add, and what registration does to them and around them while
// the feature is open or closed on this server.
import * as Effect from "effect/Effect";
import { McpSchema, type McpServer } from "effect/ai";

import { fwaiServerFeatureOpen } from "../../../fwai/fwaiFeatureGate.ts";
import { linkToolRefused, WINDOW_LINK_REFUSAL } from "../../../personalAgent/jobs/windowLinks.ts";
import { LOOKUP_GATE_TOOL } from "./lookupGate.ts";
import { JobToolkit } from "./tools.ts";

const JOB_TOOLS: ReadonlyArray<string> = [...Object.keys(JobToolkit.tools), LOOKUP_GATE_TOOL];

/** The jobs' tools, for a server the feature is closed on. */
export const closedJobTools = Effect.map(fwaiServerFeatureOpen("botJobs"), (open) =>
  open ? [] : JOB_TOOLS,
);

type AddTool = McpServer.McpServer["Service"]["addTool"];
type ToolOptions = Parameters<AddTool>[0];

/** `delegate_task` without `job` while the feature is closed; no word of WORK.md while it is open. */
export const jobToolSchema = Effect.map(
  fwaiServerFeatureOpen("botJobs"),
  (open) =>
    <Options extends ToolOptions>(options: Options): Options => {
      const { tool } = options;
      if (open && tool.name === "fwai_agent_work_start") {
        return {
          ...options,
          tool: new McpSchema.Tool({
            ...tool,
            description: tool.description?.replace("WORK.md hold", "your jobs hold"),
          }),
        };
      }
      if (open || tool.name !== "delegate_task") return options;
      const { job: _job, ...properties } = (tool.inputSchema as Record<string, unknown>)
        .properties as Record<string, unknown>;
      return {
        ...options,
        tool: new McpSchema.Tool({
          ...tool,
          inputSchema: { ...(tool.inputSchema as object), properties } as typeof tool.inputSchema,
        }),
      };
    },
);

/** Linking to the Bot's window or watching a pull request there is refused with where it belongs. */
export const windowLinkCall = (
  tool: string,
  payload: unknown,
  caller: string | undefined,
): McpSchema.CallToolResult | null =>
  linkToolRefused(tool, payload, caller)
    ? new McpSchema.CallToolResult({
        isError: true,
        content: [{ type: "text", text: WINDOW_LINK_REFUSAL }],
      })
    : null;
