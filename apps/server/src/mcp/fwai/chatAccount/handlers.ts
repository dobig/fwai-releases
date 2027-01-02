import {
  type FwaiChatClientRequest,
  FwaiEnvironmentToolError,
  fwaiChatToolInputProblem,
} from "@t3tools/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

import * as McpToolAccess from "../../McpToolAccess.ts";
import { requestOriginClient } from "../currentClient/originClient.ts";
import {
  FWAI_CHAT_CONTACTS_TOOL,
  FWAI_CHAT_GROUP_TOOL,
  FWAI_CHAT_PREFERENCES_TOOL,
  FWAI_CHAT_READ_TOOL,
  FWAI_CHAT_SEND_TOOL,
  FwaiChatAccountToolkit,
} from "./tools.ts";

// The client bounds each of its waits (about 20 s); paging back through history can take a few.
const CHAT_TIMEOUT = Duration.seconds(60);

const invalid = (message: string) =>
  new FwaiEnvironmentToolError({ code: "invalid_request", message });

/**
 * Sending, and opening the direct chat to send in, may go to another client of the same account
 * when the one the message came from is gone; nothing else does.
 */
const sendsMessage = (chat: FwaiChatClientRequest) =>
  chat.tool === "send" && (chat.input.action === "send" || chat.input.action === "open_dm");

/** Hands the call to the client whose message started the run; nothing here acts on the relay. */
const viaClient = Effect.fn("fwai.mcp.chatAccount")(function* (chat: FwaiChatClientRequest) {
  const problem = fwaiChatToolInputProblem(chat);
  if (problem !== undefined) return yield* invalid(problem);
  const answer = yield* requestOriginClient(
    { action: "chat", chat },
    { timeout: CHAT_TIMEOUT, sameAccountStandIn: sendsMessage(chat) },
  );
  if (answer.action !== "chat") return yield* invalid("The client answered another action.");
  return answer.result;
});

/** Any live owner run may act as the user's chat account, whatever the thread's runtime mode. */
const asUser = <P>(handle: (params: P) => ReturnType<typeof viaClient>) =>
  McpToolAccess.writes(handle, {
    linkedCallers: { refused: "act as this environment's owner in chat" },
  });

export const layer = McpToolAccess.toLayer(FwaiChatAccountToolkit, {
  [FWAI_CHAT_READ_TOOL]: McpToolAccess.reads((input) => viaClient({ tool: "read", input })),
  [FWAI_CHAT_SEND_TOOL]: asUser((input) => viaClient({ tool: "send", input })),
  [FWAI_CHAT_GROUP_TOOL]: asUser((input) => viaClient({ tool: "group", input })),
  [FWAI_CHAT_CONTACTS_TOOL]: asUser((input) => viaClient({ tool: "contacts", input })),
  [FWAI_CHAT_PREFERENCES_TOOL]: McpToolAccess.either(
    (input) => input.action === "read",
    McpToolAccess.reads((input) => viaClient({ tool: "preferences", input })),
    asUser((input) => viaClient({ tool: "preferences", input })),
  ),
});
