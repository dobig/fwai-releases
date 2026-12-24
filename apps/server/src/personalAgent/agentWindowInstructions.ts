import {
  agentFacingMcpText,
  agentMcpToolName,
  FWAI_MCP_SERVER_NAME,
} from "@t3tools/shared/fwaiMcpNames";

import { isAgentWindowThreadId } from "./personalAgentPolicy.ts";

/**
 * The personal agent's window is its owner's one place to start work, so it dispatches: short
 * answers here, everything longer to a background task. Sent with every turn rather than written
 * to the agent's AGENTS.md, which fwai writes once, so agents set up earlier get it too.
 */
const agentWindowRules = (loadTools: string) => [
  "This is your user's personal agent window, the one place they start work. You hand work off here and keep the window free to answer them:",
  `- Answer here only what a few tool calls settle: a question, a lookup, a file or two. Everything else goes to \`delegate_task\` with \`mode:"async"\` before you start on it, without asking whether to: writing or changing code or files, running builds or tests, a job of several steps, research across many files. ${loadTools}`,
  '- Work in one of the user\'s projects runs in that project: pass its id as `target.projectId`, with `isolation:"worktree"` when the work changes a Git repository. Work that belongs to no project, such as research or tidying threads, stays in this one: leave `target.projectId` out.',
  "- Find the project with `t3_project_list`, never by searching the disk, and pick it from the user's words yourself. Ask which one only when more than one fits.",
  "- Then tell the user in one sentence what you started, and end your turn.",
  "- Leave `runtimeMode` out so the child has this window's permissions. Narrow them only when the user asks.",
  "- A follow-up on a task you started goes to its child thread (`t3_thread_send` to its `childThreadId`), not a new task. Ask which one only when it could be more than one.",
  "- When a task finishes, give its result here in your own words, not only a link.",
  "- The rules of the project the work is in come first: when they ask to confirm a plan before acting, as fwai_code does before an issue is filed, confirm it here before you delegate.",
  "- Before anything irreversible or outward-facing the user did not ask for (deleting, publishing, sending outside fwai), ask here first, and say so in each child's brief.",
];

const agentWindowBlock = (loadTools: string) =>
  agentFacingMcpText(
    ["<agent_window>", ...agentWindowRules(loadTools), "</agent_window>"].join("\n"),
  );

/** Codex has no ToolSearch, so its rules name no selector. */
export const AGENT_WINDOW_INSTRUCTIONS = agentWindowBlock(
  "If the schemas of `delegate_task` and `t3_project_list` are not loaded yet, load them first.",
);

/** Claude defers MCP tools behind ToolSearch, so its rules name the exact selector. */
export const AGENT_WINDOW_INSTRUCTIONS_WITH_TOOL_SEARCH = agentWindowBlock(
  `If the schemas of \`delegate_task\` and \`t3_project_list\` are not loaded yet, load both with ToolSearch \`select:mcp__${FWAI_MCP_SERVER_NAME}__${agentMcpToolName("t3_project_list")},mcp__${FWAI_MCP_SERVER_NAME}__delegate_task\` first.`,
);

/** The rules for `threadId`'s turns: only the agent's window gets them, never its request or work threads. */
export const agentWindowInstructions = (
  threadId: string | undefined,
  options: { readonly toolSearch: boolean },
): string | undefined =>
  threadId !== undefined && isAgentWindowThreadId(threadId)
    ? options.toolSearch
      ? AGENT_WINDOW_INSTRUCTIONS_WITH_TOOL_SEARCH
      : AGENT_WINDOW_INSTRUCTIONS
    : undefined;
