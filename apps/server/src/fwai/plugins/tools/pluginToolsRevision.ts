// fwai: how often the plugin tool catalog sessions see changed (its text, or which of the two
// tools is offered). A live session reloads fwai's MCP server before a turn once the number it
// loaded at differs: two numbers in memory, no polling. One per process, like the MCP server.
let revision = 0;

export const pluginToolsRevision = (): number => revision;

/** Raised by the MCP server's catalog fiber each time a description it serves changes. */
export const raisePluginToolsRevision = (): number => ++revision;
