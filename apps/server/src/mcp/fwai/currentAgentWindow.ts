// fwai: whether an MCP caller is the personal agent's window, for what only that window may do. By
// the agent's own record, never by the id's shape: a client may make a thread with any id.
import { OrchestratorMcpFailure, type ProjectId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as PersonalAgentService from "../../personalAgent/PersonalAgentService.ts";

export const isCurrentAgentWindow = Effect.fn("fwai.mcp.isCurrentAgentWindow")(function* (
  threadId: string | undefined,
) {
  if (threadId === undefined) return false;
  const agents = yield* Effect.serviceOption(PersonalAgentService.PersonalAgentService);
  if (Option.isNone(agents)) return false;
  return (yield* agents.value.currentWindow) === threadId;
});

/** The project `secret_list` reads: the caller's, or the one the agent's window names. */
export const secretListProject = Effect.fn("fwai.mcp.secretListProject")(function* (
  thread: { readonly id: string; readonly projectId: ProjectId },
  projectId: ProjectId | undefined,
) {
  if (projectId === undefined) return thread.projectId;
  if (yield* isCurrentAgentWindow(thread.id)) return projectId;
  return yield* new OrchestratorMcpFailure({
    code: "invalid_request",
    message:
      "Only fwai Bot's window may name another project. Omit projectId for this thread's project.",
  });
});
