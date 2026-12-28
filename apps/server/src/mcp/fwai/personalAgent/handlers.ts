import {
  AGENT_REQUEST_BODY_MAX_LENGTH,
  agentInboxEntry,
  agentOutboxEntry,
  type AgentDecision,
  type FwaiClientAction,
  type FwaiClientRelayPersonalAgentOperation,
  FwaiEnvironmentToolError,
  type FwaiPersonalAgentPermissionsPatch,
  type FwaiPersonalAgentToolInput,
  type FwaiPersonalAgentToolResult,
  type PersonalAgentPermissions,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import {
  descendsFrom,
  descendsFromAgentWindow,
  recordedParentOf,
} from "../../../personalAgent/agentWindowFamily.ts";
import { isAgentOwnThreadId } from "../../../personalAgent/personalAgentPolicy.ts";
import * as PersonalAgentService from "../../../personalAgent/PersonalAgentService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { requestOriginClient } from "../currentClient/originClient.ts";
import { FWAI_PERSONAL_AGENT_TOOL, FwaiPersonalAgentToolkit } from "./tools.ts";

const invalid = (message: string) =>
  new FwaiEnvironmentToolError({ code: "invalid_request", message });

const required = <A>(value: A | undefined, name: string) =>
  value === undefined ? Effect.fail(invalid(`Give \`${name}\`.`)) : Effect.succeed(value);

const mergePermissions = (
  current: PersonalAgentPermissions,
  patch: FwaiPersonalAgentPermissionsPatch,
): PersonalAgentPermissions => {
  const { allProjects, ...rest } = patch;
  const defined = Object.fromEntries(
    Object.entries(rest).filter(([, value]) => value !== undefined),
  ) as Partial<PersonalAgentPermissions>;
  const grants = Object.fromEntries(
    Object.entries(allProjects ?? {}).filter(([, value]) => value !== undefined),
  );
  return { ...current, ...defined, allProjects: { ...current.allProjects, ...grants } };
};

const threadParents = Effect.map(ThreadManagementService.ThreadManagementService, (threads) =>
  recordedParentOf((threadId) => threads.getThreadRecords(threadId, [])),
);

/**
 * The agent never widens its own grants: neither its threads nor anything they delegate (a child
 * gets a fresh id and inherits the message's client) may change it or decide its requests.
 */
const refuseAgentThreads = Effect.fn("fwai.mcp.personalAgent.refuseAgentThreads")(function* () {
  const threadId = (yield* McpInvocationContext.McpInvocationContext).thread?.threadId;
  if (threadId === undefined) return;
  const service = yield* PersonalAgentService.PersonalAgentService;
  const parentOf = yield* threadParents;
  const isAgents = (id: string) =>
    service.isRequestThread(id) || isAgentOwnThreadId(id)
      ? Effect.succeed(true)
      : service.isAgentThread(id);
  if (yield* descendsFrom(isAgents, parentOf, threadId)) {
    return yield* invalid("fwai Bot cannot change its own settings or decide requests.");
  }
});

const inClient = Effect.fn("fwai.mcp.personalAgent.inClient")(function* (
  operation: FwaiClientRelayPersonalAgentOperation,
  fields: Omit<
    Extract<FwaiClientAction, { readonly action: "relay_personal_agent" }>,
    "action" | "operation"
  > = {},
) {
  const result = yield* requestOriginClient({
    action: "relay_personal_agent",
    operation,
    ...fields,
  });
  if (result.action !== "relay_personal_agent") {
    return yield* invalid("The client answered another action.");
  }
  const { action: _action, ...answer } = result;
  return answer;
});

/** The window and its tasks get no colleague's words, whatever the client answered. */
const requestsFor = Effect.fn("fwai.mcp.personalAgent.requests")(function* (
  callerThreadId: string | undefined,
) {
  const answer = yield* inClient("requests");
  const parentOf = yield* threadParents;
  if (callerThreadId === undefined || !(yield* descendsFromAgentWindow(parentOf, callerThreadId))) {
    return answer;
  }
  // `request` is another action's answer.
  const { request: _request, inbox, outbox, ...rest } = answer;
  return {
    ...rest,
    ...(inbox === undefined ? {} : { inbox: inbox.map(agentInboxEntry) }),
    ...(outbox === undefined ? {} : { outbox: outbox.map(agentOutboxEntry) }),
  } satisfies FwaiPersonalAgentToolResult;
});

/** accept sends what the agent proposed unless the call replaces it, as the approval card does. */
const decisionFor = Effect.fn("fwai.mcp.personalAgent.decisionFor")(function* (
  input: FwaiPersonalAgentToolInput,
  decision: "reject" | "forward",
) {
  if (decision === "reject") {
    return {
      decision: "reject",
      ...(input.reason === undefined ? {} : { reason: input.reason }),
    } satisfies AgentDecision;
  }
  const text = yield* required(input.text, "text");
  if (text.length > AGENT_REQUEST_BODY_MAX_LENGTH) {
    return yield* invalid(
      `A forward's \`text\` is a new request: at most ${AGENT_REQUEST_BODY_MAX_LENGTH} characters.`,
    );
  }
  return {
    decision: "forward",
    toAccountId: yield* required(input.accountId, "accountId"),
    text,
  } satisfies AgentDecision;
});

const write = Effect.fn("fwai.mcp.personalAgent.write")(function* (
  input: FwaiPersonalAgentToolInput,
) {
  yield* refuseAgentThreads();
  const service = yield* PersonalAgentService.PersonalAgentService;
  switch (input.action) {
    case "set_enabled":
      return {
        state: yield* service.setEnabled({
          enabled: yield* required(input.enabled, "enabled"),
          ...(input.modelSelection === undefined ? {} : { modelSelection: input.modelSelection }),
        }),
      };
    case "configure":
      if (input.modelSelection === undefined && input.instructions === undefined) {
        return yield* invalid("Give `modelSelection` or `instructions`.");
      }
      return {
        state: yield* service.configure({
          ...(input.modelSelection === undefined ? {} : { modelSelection: input.modelSelection }),
          ...(input.instructions === undefined ? {} : { instructions: input.instructions }),
        }),
      };
    case "set_permissions": {
      const patch = yield* required(input.permissions, "permissions");
      const current = yield* service.getState;
      return {
        state: yield* service.setPermissions(mergePermissions(current.permissions, patch)),
      };
    }
    case "decide_request": {
      const requestId = yield* required(input.requestId, "requestId");
      const decision = yield* required(input.decision, "decision");
      if (decision === "accept") {
        return yield* inClient("accept", {
          requestId,
          ...(input.text === undefined ? {} : { text: input.text }),
          ...(input.proposedAction === undefined ? {} : { proposedAction: input.proposedAction }),
        });
      }
      return yield* inClient("decide", {
        requestId,
        decision: yield* decisionFor(input, decision),
      });
    }
    case "block":
    case "unblock":
      return yield* inClient(input.action, {
        accountId: yield* required(input.accountId, "accountId"),
      });
    default:
      return yield* invalid(`Unknown action ${input.action}.`);
  }
});

export const layer = McpToolAccess.toLayer(FwaiPersonalAgentToolkit, {
  [FWAI_PERSONAL_AGENT_TOOL]: McpToolAccess.either(
    (input) => input.action === "read" || input.action === "requests",
    McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        if (input.action === "requests") {
          return yield* requestsFor(
            (yield* McpInvocationContext.McpInvocationContext).thread?.threadId,
          );
        }
        const service = yield* PersonalAgentService.PersonalAgentService;
        return { state: yield* service.getState };
      }),
    ),
    McpToolAccess.writesEnvironment((input) => write(input)),
  ),
});
