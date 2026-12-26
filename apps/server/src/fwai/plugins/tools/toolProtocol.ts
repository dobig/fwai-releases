// fwai: the messages between a plugin tool's worker and the server. Both sides send JSON text
// only; the parent checks a message's length before it parses it, and decodes what plugin code
// asked for with a closed schema, so no object built by plugin code crosses the boundary.
import * as Schema from "effect/Schema";

export interface ToolWorkerLimits {
  /** Computing per synchronous turn, reset before each entry into the engine. */
  readonly turnMs: number;
  /** Computing over the whole call; waiting on a host call costs none. */
  readonly totalMs: number;
  readonly memoryBytes: number;
  readonly stackBytes: number;
  readonly hostCalls: number;
  readonly fetches: number;
  readonly inFlight: number;
  readonly messageBytes: number;
  readonly resultBytes: number;
  readonly logLines: number;
  readonly logChars: number;
}

export type ToolWorkerData =
  | {
      readonly mode: "inspect";
      readonly source: string;
      readonly toolNames: ReadonlyArray<string>;
      readonly limits: ToolWorkerLimits;
    }
  | {
      readonly mode: "run";
      readonly source: string;
      readonly tool: string;
      readonly argumentsJson: string;
      readonly limits: ToolWorkerLimits;
    };

/** What `fwai.*` asks the server for, as the worker sends it. */
export const ToolHostRequest = Schema.Union([
  Schema.TaggedStruct("storage.get", { key: Schema.String }),
  Schema.TaggedStruct("storage.list", { prefix: Schema.optionalKey(Schema.String) }),
  Schema.TaggedStruct("storage.set", {
    key: Schema.String,
    value: Schema.Unknown,
    expectedRevision: Schema.optionalKey(Schema.Number),
  }),
  Schema.TaggedStruct("storage.delete", {
    key: Schema.String,
    expectedRevision: Schema.optionalKey(Schema.Number),
  }),
  Schema.TaggedStruct("fetch", {
    url: Schema.String,
    method: Schema.optionalKey(Schema.String),
    headers: Schema.optionalKey(Schema.Array(Schema.Tuple([Schema.String, Schema.String]))),
    body: Schema.optionalKey(Schema.String),
  }),
]);
export type ToolHostRequest = typeof ToolHostRequest.Type;

export const ToolWorkerMessage = Schema.Union([
  Schema.TaggedStruct("host", { id: Schema.Number, request: ToolHostRequest }),
  Schema.TaggedStruct("log", { text: Schema.String }),
  Schema.TaggedStruct("done", { resultJson: Schema.String }),
  Schema.TaggedStruct("failed", { message: Schema.String }),
]);
export type ToolWorkerMessage = typeof ToolWorkerMessage.Type;

/** The server's answer to one host call. */
export type ToolHostReply =
  | { readonly id: number; readonly ok: true; readonly value: unknown }
  | { readonly id: number; readonly ok: false; readonly code: string; readonly message: string };
