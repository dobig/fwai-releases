/**
 * fwai: upstream's peer links (linked environments) stay off. fwai's linked threads (`links.*`,
 * `fwai_link_*`) are a separate feature. See docs/fwai/upstream-ledger.tsv.
 */

/** Upstream's MCP tools that only serve peer links; fwai does not register them. */
export const PEER_LINK_MCP_TOOLS: ReadonlySet<string> = new Set([
  "t3_environment_links",
  "t3_environment_link",
  "t3_environment_unlink",
  "t3_thread_handoff",
  "t3_thread_import",
]);

const PEER_LINK_TOOL_MENTION =
  /(?<![A-Za-z0-9_])(?:t3_|fwai_code_)(?:environment_(?:links?|unlink)|thread_(?:handoff|import))(?![A-Za-z0-9_])/;

/** Agent instructions without the lines that send agents to peer link tools. */
export const withoutPeerLinkInstructions = (text: string): string =>
  text
    .split("\n")
    .filter((line) => !PEER_LINK_TOOL_MENTION.test(line))
    .join("\n");

/** Whether `text` names a peer link tool, under its upstream or its agent-facing name. */
export const mentionsPeerLinkTool = (text: string): boolean => PEER_LINK_TOOL_MENTION.test(text);
