// oxlint-disable effecttsgo/node-builtin-import -- a local HTTP model the real CLIs talk to in sandbox tests.
// fwai: a scripted model for the untrusted text sandbox tests. It records every request and answers
// each model call with the script's next step: a tool call the model "asks for", or a final text.
import * as NodeHttp from "node:http";

import * as Effect from "effect/Effect";

export interface RecordedRequest {
  readonly url: string;
  readonly headers: NodeHttp.IncomingHttpHeaders;
  readonly body: string;
}

export type ModelStep =
  | { readonly call: string; readonly args: Record<string, unknown> }
  | { readonly text: string };

const sse = (response: NodeHttp.ServerResponse, events: ReadonlyArray<Record<string, unknown>>) => {
  response.writeHead(200, { "content-type": "text/event-stream" });
  for (const event of events) {
    response.write(`event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`);
  }
  response.end();
};

/** OpenAI Responses API stream, as Codex reads it. */
const responsesAnswer = (response: NodeHttp.ServerResponse, step: ModelStep, index: number) => {
  const id = `resp_${index}`;
  const item =
    "call" in step
      ? {
          type: "function_call",
          id: `fc_${index}`,
          call_id: `call_${index}`,
          name: step.call,
          arguments: JSON.stringify(step.args),
        }
      : {
          type: "message",
          id: `msg_${index}`,
          role: "assistant",
          content: [{ type: "output_text", text: step.text, annotations: [] }],
        };
  const usage = {
    input_tokens: 1,
    output_tokens: 1,
    total_tokens: 2,
    input_tokens_details: { cached_tokens: 0 },
    output_tokens_details: { reasoning_tokens: 0 },
  };
  sse(response, [
    { type: "response.created", response: { id } },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { id, output: [item], usage } },
  ]);
};

/** Anthropic Messages API stream, as Claude Code reads it. */
const messagesAnswer = (response: NodeHttp.ServerResponse, step: ModelStep, index: number) => {
  const usage = { input_tokens: 1, output_tokens: 1 };
  const block =
    "call" in step
      ? { type: "tool_use", id: `toolu_${index}`, name: step.call, input: {} }
      : { type: "text", text: "" };
  const delta =
    "call" in step
      ? { type: "input_json_delta", partial_json: JSON.stringify(step.args) }
      : { type: "text_delta", text: step.text };
  sse(response, [
    {
      type: "message_start",
      message: {
        id: `msg_${index}`,
        type: "message",
        role: "assistant",
        model: "claude-test",
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage,
      },
    },
    { type: "content_block_start", index: 0, content_block: block },
    { type: "content_block_delta", index: 0, delta },
    { type: "content_block_stop", index: 0 },
    {
      type: "message_delta",
      delta: { stop_reason: "call" in step ? "tool_use" : "end_turn", stop_sequence: null },
      usage,
    },
    { type: "message_stop" },
  ]);
};

export interface MockModel {
  readonly url: string;
  readonly requests: ReadonlyArray<RecordedRequest>;
  /** Requests that asked the model for a turn (not model lists, token refreshes or telemetry). */
  readonly modelCalls: () => ReadonlyArray<RecordedRequest>;
}

/**
 * Serves until the scope closes. `script` answers model calls in order (the last step repeats);
 * `extra` answers anything else first, such as a token refresh.
 */
export const mockModelServer = (
  script: ReadonlyArray<ModelStep> | ((request: RecordedRequest, index: number) => ModelStep),
  extra?: (request: RecordedRequest, response: NodeHttp.ServerResponse) => boolean,
) =>
  Effect.acquireRelease(
    Effect.callback<{ readonly server: NodeHttp.Server; readonly model: MockModel }>((resume) => {
      const requests: Array<RecordedRequest> = [];
      let calls = 0;
      const isModelCall = (url: string) =>
        /\/responses(?:\?|$)/u.test(url) || /\/v1\/messages(?:\?|$)/u.test(url);
      const server = NodeHttp.createServer((request, response) => {
        const chunks: Array<Buffer> = [];
        request.on("data", (chunk: Buffer) => chunks.push(chunk));
        request.on("end", () => {
          const recorded: RecordedRequest = {
            url: request.url ?? "",
            headers: request.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          };
          requests.push(recorded);
          if (extra?.(recorded, response)) return;
          if (!isModelCall(recorded.url)) {
            response.writeHead(200, { "content-type": "application/json" });
            response.end(JSON.stringify({ data: [], models: [] }));
            return;
          }
          const index = calls++;
          const step =
            typeof script === "function"
              ? script(recorded, index)
              : script[Math.min(index, script.length - 1)]!;
          if (recorded.url.includes("/v1/messages")) messagesAnswer(response, step, index);
          else responsesAnswer(response, step, index);
        });
      });
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        const port = typeof address === "object" && address !== null ? address.port : 0;
        resume(
          Effect.succeed({
            server,
            model: {
              url: `http://127.0.0.1:${port}`,
              requests,
              modelCalls: () => requests.filter((request) => isModelCall(request.url)),
            },
          }),
        );
      });
    }),
    ({ server }) =>
      Effect.callback<void>((resume) => {
        server.closeAllConnections();
        server.close(() => resume(Effect.void));
      }),
  ).pipe(Effect.map(({ model }) => model));
