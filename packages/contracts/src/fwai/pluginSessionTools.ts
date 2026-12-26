// fwai: how a session names one of a plugin's tools, and what comes back: the plugin's text
// fenced, so it stays data, and a label the timeline shows instead of the tool's bare title.
import * as Schema from "effect/Schema";

import { FwaiPluginId } from "./plugins.ts";

export const FwaiPluginToolCallInput = Schema.Struct({
  plugin: FwaiPluginId.annotate({ description: "The plugin id, before the dot in the list." }),
  tool: Schema.String.annotate({ description: "The tool name, after the dot." }),
  arguments: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)).annotate({
    description: "The tool's arguments, matching its inputSchema.",
  }),
});
export type FwaiPluginToolCallInput = typeof FwaiPluginToolCallInput.Type;

export const FwaiPluginToolCallResult = Schema.Struct({
  notice: Schema.String,
  /** `<plugin name>: <tool title or name>`, at most 140 characters: the timeline's title. */
  pluginToolLabel: Schema.String,
  /** What the tool returned, as text or JSON, fenced. */
  result: Schema.String,
});
export type FwaiPluginToolCallResult = typeof FwaiPluginToolCallResult.Type;
