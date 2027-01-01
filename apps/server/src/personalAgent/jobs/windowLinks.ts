// fwai: nothing of a repository hangs on the Bot's window: no issue, pull request or branch. All
// work passes through it, so its links would only pile up; they belong to the thread that does the
// work, and the job lists them as its output. Issues and pull requests themselves are not touched.
import {
  CommandId,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import { agentFacingMcpText } from "@t3tools/shared/fwaiMcpNames";

import { isAgentWindowThreadId } from "../personalAgentPolicy.ts";
import { jobsLive } from "./jobsLive.ts";

export const WINDOW_LINK_REFUSAL = agentFacingMcpText(
  "fwai Bot's window links no issues or pull requests and watches none: the thread that does the work does. Send this to the job's agent, or add the link to the job with fwai_job op output. You can still write the link in your reply.",
);

const isWindow = (threadId: unknown) =>
  typeof threadId === "string" && jobsLive() && isAgentWindowThreadId(threadId);

export type WindowLinkVerdict =
  | { readonly type: "refuse" }
  | { readonly type: "send"; readonly command: OrchestrationV2ServerCommand };

/**
 * What becomes of a command that would hang something of a repository on a window: one an agent or
 * a person asked for is refused; one the server makes by itself changes nothing, so what it came
 * with (a finished command, a pull request just opened) goes on.
 */
export const windowLinkVerdict = (command: OrchestrationV2ServerCommand): WindowLinkVerdict => {
  const send = (next: OrchestrationV2ServerCommand) => ({ type: "send" as const, command: next });
  if (!("threadId" in command) || !isWindow(command.threadId)) return send(command);
  switch (command.type) {
    case "thread.issue.link":
      return { type: "refuse" };
    case "thread.pull-request.watch":
      return command.watching ? { type: "refuse" } : send(command);
    case "thread.pull-request.link": {
      if (command.source !== "created" && command.source !== "stack") return { type: "refuse" };
      const { commandId, threadId, host, repository, number } = command;
      // Unlinking what is not linked leaves the thread as it is.
      return send({
        type: "thread.pull-request.unlink",
        commandId,
        threadId,
        host,
        repository,
        number,
      });
    }
    case "thread.metadata.update": {
      const { linkedPullRequest, branch, ...rest } = command;
      return linkedPullRequest == null && branch == null
        ? send(command)
        : send({
            ...rest,
            ...(linkedPullRequest === null ? { linkedPullRequest } : {}),
            ...(branch === null ? { branch } : {}),
          });
    }
    // The answer to a search for its branch's pull request that began before jobs did.
    case "thread.pull-request.sync": {
      const { linkedPullRequest: _linked, ...rest } = command;
      return send({ ...rest, branchPullRequest: null });
    }
    default:
      return send(command);
  }
};

/** Threads whose branch the server may look for a pull request of. */
export const withoutWindowThreads = <
  T extends { readonly id: string },
  S extends { readonly threads: ReadonlyArray<T> },
>(
  snapshot: S & { readonly threads: ReadonlyArray<T> },
): S =>
  snapshot.threads.some(({ id }) => isWindow(id))
    ? { ...snapshot, threads: snapshot.threads.filter(({ id }) => !isWindow(id)) }
    : snapshot;

const LINK_TOOLS: ReadonlySet<string> = new Set([
  "link_issue",
  "link_pull_request",
  "link_pull_requests",
  "watch_pull_request",
]);

/** Refused before the tool runs, so the agent reads why. */
export const linkToolRefused = (
  tool: string,
  payload: unknown,
  caller: string | undefined,
): boolean => {
  if (!LINK_TOOLS.has(tool)) return false;
  const named =
    typeof payload === "object" && payload !== null && "threadId" in payload
      ? payload.threadId
      : undefined;
  return isWindow(named ?? caller);
};

/**
 * What takes off everything of a repository a window has from before: its links, its branch and that
 * branch's pull request. Issues, pull requests and branches themselves stay as they are.
 */
export const windowUnlinks = (
  shell: Pick<
    OrchestrationV2ThreadShell,
    | "id"
    | "projectId"
    | "updatedAt"
    | "worktreePath"
    | "branch"
    | "branchPullRequest"
    | "pullRequests"
    | "issues"
    | "linkedPullRequest"
  >,
  /** Null when its project is gone: then nothing can say what its branch's pull request was. */
  workspaceRoot: string | null,
): ReadonlyArray<OrchestrationV2ServerCommand> => {
  const { id: threadId, projectId, worktreePath, branch } = shell;
  const linkedPullRequest = shell.linkedPullRequest ?? null;
  const branchPullRequest = shell.branchPullRequest ?? null;
  const at = shell.updatedAt.epochMilliseconds;
  const commandId = (what: string) => CommandId.make(`fwai-window-unlink:${threadId}:${what}`);
  return [
    // First: it only goes through while the window is as it was read.
    ...(branchPullRequest === null || workspaceRoot === null
      ? []
      : [
          {
            type: "thread.pull-request.sync" as const,
            commandId: commandId(`branch-pull-request:${at}`),
            threadId,
            projectId,
            snapshotSequence: 0,
            expected: { workspaceRoot, branch, worktreePath, linkedPullRequest, branchPullRequest },
            branchPullRequest: null,
          },
        ]),
    ...(branch === null && linkedPullRequest === null
      ? []
      : [
          {
            type: "thread.metadata.update" as const,
            commandId: commandId(`${at}`),
            threadId,
            ...(branch === null ? {} : { branch: null }),
            ...(linkedPullRequest === null ? {} : { linkedPullRequest: null }),
          },
        ]),
    ...(shell.pullRequests ?? [])
      .filter(({ source }) => source !== "stack-dismissed")
      .map(({ host, repository, number, linkedAt }) => ({
        type: "thread.pull-request.unlink" as const,
        commandId: commandId(`${host}/${repository}#${number}:${linkedAt}`),
        threadId,
        host,
        repository,
        number,
      })),
    ...(shell.issues ?? []).map(({ tracker, host, scope, key, linkedAt }) => ({
      type: "thread.issue.unlink" as const,
      commandId: commandId(`${tracker}:${host}/${scope}#${key}:${linkedAt}`),
      threadId,
      tracker,
      host,
      scope,
      key,
    })),
  ];
};
