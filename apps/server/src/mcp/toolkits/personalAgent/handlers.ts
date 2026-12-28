import { agentInboxEntry, type AgentRequestId, OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as PersonalAgentService from "../../../personalAgent/PersonalAgentService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { requestOriginClient } from "../../fwai/currentClient/originClient.ts";
import { PersonalAgentToolkit } from "./tools.ts";

const callerThread = (tool: string) =>
  McpInvocationContext.McpInvocationContext.pipe(
    Effect.flatMap((scope) => McpInvocationContext.requireThreadScope(scope, tool)),
    Effect.map((scope) => scope.thread.threadId),
  );

/** The sender withdraws a pending request, as its card's Cancel does, with the client's account. */
const cancelRequest = Effect.fn("mcp.personalAgent.cancelRequest")(function* (
  requestId: AgentRequestId,
) {
  const result = yield* requestOriginClient({
    action: "relay_personal_agent",
    operation: "cancel",
    requestId,
  });
  if (result.action !== "relay_personal_agent" || result.request === undefined) {
    return yield* new OrchestratorMcpFailure({
      code: "orchestration_error",
      message: "The client answered another action.",
    });
  }
  return { requestId: result.request.id, status: result.request.status };
});

const handlers = {
  fwai_agent_request: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      if (input.cancelRequestId !== undefined) return yield* cancelRequest(input.cancelRequestId);
      const threadId = yield* callerThread("fwai_agent_request");
      if (input.to === undefined || input.body === undefined) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "Give `to` and `body`, or `cancelRequestId` to withdraw a request.",
        });
      }
      const service = yield* PersonalAgentService.PersonalAgentService;
      const request = yield* service.ask({
        threadId,
        toAccountId: input.to,
        body: input.body,
        ...(input.context === undefined ? {} : { context: input.context }),
      });
      // Written on this computer, not yet at the relay: it goes once the computer is online.
      return {
        requestId: request.id,
        status:
          request.progress === "queued"
            ? "queued: it is sent once this computer is online"
            : request.status,
      };
    }),
  ),
  fwai_agent_colleagues: McpToolAccess.readsAsCaller(() =>
    Effect.gen(function* () {
      const threadId = yield* callerThread("fwai_agent_colleagues");
      const service = yield* PersonalAgentService.PersonalAgentService;
      return { colleagues: yield* service.colleagues(threadId) };
    }),
  ),
  fwai_agent_inbox: McpToolAccess.readsAsCaller(() =>
    Effect.gen(function* () {
      const threadId = yield* callerThread("fwai_agent_inbox");
      const service = yield* PersonalAgentService.PersonalAgentService;
      return { requests: (yield* service.inbox(threadId)).map(agentInboxEntry) };
    }),
  ),
  fwai_agent_propose: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const threadId = yield* callerThread("fwai_agent_propose");
      const service = yield* PersonalAgentService.PersonalAgentService;
      const request = yield* service.propose({
        callerThreadId: threadId,
        requestId: input.requestId,
        proposal: {
          summary: input.summary,
          action: input.action,
          draft: input.draft,
          disclosure: input.disclosure,
          suspicious: input.suspicious ?? [],
        },
      });
      return { requestId: request.requestId, status: request.outcome };
    }),
  ),
  fwai_agent_thread_list: McpToolAccess.readsAsCaller(() =>
    Effect.gen(function* () {
      const threadId = yield* callerThread("fwai_agent_thread_list");
      const service = yield* PersonalAgentService.PersonalAgentService;
      return { threads: yield* service.listThreads(threadId) };
    }),
  ),
  fwai_agent_thread_read: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const threadId = yield* callerThread("fwai_agent_thread_read");
      const service = yield* PersonalAgentService.PersonalAgentService;
      return { messages: yield* service.readThread(threadId, input.threadId) };
    }),
  ),
  fwai_agent_prior_request_read: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const threadId = yield* callerThread("fwai_agent_prior_request_read");
      const service = yield* PersonalAgentService.PersonalAgentService;
      return yield* service.readPriorRequest(threadId, input.requestId);
    }),
  ),
  fwai_agent_work_start: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const threadId = yield* callerThread("fwai_agent_work_start");
      const service = yield* PersonalAgentService.PersonalAgentService;
      yield* service.startWork({
        callerThreadId: threadId,
        requestId: input.requestId,
        context: input.context,
      });
      return { requestId: input.requestId, status: "started" };
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof PersonalAgentToolkit.tools>;

export const layer = McpToolAccess.toLayer(PersonalAgentToolkit, handlers);
