// fwai: `fwai_thread_shares`. Shares, guest links and invite links of a thread stay on the server
// (the RPCs' services); what the user's account decides on the relay goes through their client.
import {
  FwaiClientActionError,
  FwaiThreadSharesToolInput,
  FwaiThreadSharesToolResult,
  OrchestratorMcpFailure,
  type ThreadId,
  type FwaiClientRelaySharingOperation,
  type FwaiThreadSharesToolResult as Result,
} from "@t3tools/contracts";
import { DEFAULT_HOSTED_APP_URL } from "@t3tools/shared/connectAuth";
import { threadInviteUrl } from "@t3tools/shared/threadInvites";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Tool } from "effect/ai";

import { hostedAppUrlConfig } from "../../../cloud/publicConfig.ts";
import * as GuestShareService from "../../../guest/GuestShareService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ThreadShareService from "../../../threadShare/ThreadShareService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { assertSameLink } from "../../linkOrigin.ts";
import {
  assertTargetWithinLimits,
  type Caller,
  dispatchFailure,
  newCommandId,
  readThread,
  unavailable,
} from "../../threadAccess.ts";
import { requestOriginClient } from "../currentClient/originClient.ts";
import { withClientActions } from "./clientActionsInContext.ts";

const FWAI_THREAD_SHARES_TOOL = "fwai_thread_shares";

export const ThreadSharesTool = Tool.make(FWAI_THREAD_SHARES_TOOL, {
  description:
    "Share a thread and manage its access, as the user would in its share dialog; changes take effect at once. Thread actions (omit `threadId` for this thread): list (its shares, and its guest link's state: expiry, guest, messages, never the link); share (`target` {kind: account|project|organization, id, label}, `role` viewer|collaborator, `requireApproval`): ids are gateway ids, a user id, project id or the organization id, and an organization share waits for an org owner; revoke (`shareId`, `removeJoined` for an invite link); approve / reject a proposed share (`shareId`); create_invite_link (`mode` single|multi, `role`, `expiresIn` 1d|7d|30d) returns the link to send, shown only once; create_guest_link (a guest link for someone without an account, shown only now; give it only to the person it is for; needs fwai Connect and guest links on) / close_guest_link; dismiss_guest_message (`guestMessageId`). As the user's account, through the client they sent this message from: org_requests and approve_org_request / reject_org_request (`orgRequestId`) for an org owner; preview_invite / accept_invite (`token` from a link `/invite/<token>` someone sent the user) to see and join a thread shared with them.",
  parameters: FwaiThreadSharesToolInput,
  success: FwaiThreadSharesToolResult,
  failure: Schema.Union([OrchestratorMcpFailure, FwaiClientActionError]),
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    ThreadShareService.ThreadShareService,
    SecureRandom.SecureRandom,
  ],
})
  .annotate(Tool.Title, "Thread shares")
  .annotate(Tool.Destructive, true);

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });
const toFailure = (error: { readonly message: string }) => invalid(error.message);

const required = <A>(value: A | undefined, name: string) =>
  value === undefined ? Effect.fail(invalid(`Give \`${name}\`.`)) : Effect.succeed(value);

/** One sharing operation in the client the message came from, as its sharing screens do it. */
const inClient = Effect.fn("fwai.mcp.threadShares.inClient")(function* (
  operation: FwaiClientRelaySharingOperation,
  fields: { readonly requestId?: string; readonly token?: string; readonly label?: string },
) {
  const result = yield* withClientActions(
    requestOriginClient({ action: "relay_sharing", operation, ...fields }),
  );
  if (result.action !== "relay_sharing")
    return yield* invalid("The client answered another action.");
  const { action: _action, sharedThreads: _threads, ...answer } = result;
  return answer satisfies Result;
});

const inviteUrl = (token: string) =>
  hostedAppUrlConfig.pipe(
    Effect.orElseSucceed(() => DEFAULT_HOSTED_APP_URL),
    Effect.map((origin) => threadInviteUrl(origin, token)),
  );

const run = Effect.fn("fwai.mcp.threadShares")(function* (input: FwaiThreadSharesToolInput) {
  const action = input.action ?? "list";
  switch (action) {
    case "org_requests":
      return yield* inClient("org_requests", {});
    case "approve_org_request":
    case "reject_org_request":
      return yield* inClient(action, {
        requestId: yield* required(input.orgRequestId, "orgRequestId"),
      });
    case "preview_invite":
    case "accept_invite":
      return yield* inClient(action, { token: yield* required(input.token, "token") });
    default:
      break;
  }
  const { threads, projection } = yield* readThread(input.threadId);
  const threadId = projection.thread.id;
  const shares = yield* ThreadShareService.ThreadShareService;
  const dispatch = Effect.fn("fwai.mcp.threadShares.dispatch")(function* (
    command: "thread.guest-share.close" | "thread.guest-message.dismiss",
  ) {
    const commandId = yield* newCommandId();
    yield* (
      command === "thread.guest-share.close"
        ? threads.dispatch({ type: command, commandId, threadId })
        : threads.dispatch({
            type: command,
            commandId,
            threadId,
            guestMessageId: yield* required(input.guestMessageId, "guestMessageId"),
          })
    ).pipe(Effect.mapError(dispatchFailure));
  });
  switch (action) {
    case "list":
      return {
        ...(yield* shares.list(threadId).pipe(Effect.mapError(toFailure))),
        guestShare: projection.thread.guestShare ?? null,
      } satisfies Result;
    case "share":
      return yield* shares
        .grant({
          threadId,
          target: yield* required(input.target, "target"),
          role: yield* required(input.role, "role"),
          ...(input.requireApproval === undefined
            ? {}
            : { requireApproval: input.requireApproval }),
        })
        .pipe(Effect.mapError(toFailure));
    case "revoke":
      return yield* shares
        .revoke({
          threadId,
          shareId: yield* required(input.shareId, "shareId"),
          ...(input.removeJoined === undefined ? {} : { removeJoined: input.removeJoined }),
        })
        .pipe(Effect.mapError(toFailure));
    case "approve":
    case "reject":
      return yield* shares
        .decide({
          threadId,
          shareId: yield* required(input.shareId, "shareId"),
          approve: action === "approve",
        })
        .pipe(Effect.mapError(toFailure));
    case "create_invite_link": {
      const created = yield* shares
        .createLink({
          threadId,
          mode: yield* required(input.mode, "mode"),
          role: yield* required(input.role, "role"),
          expiresIn: yield* required(input.expiresIn, "expiresIn"),
          ...(input.requireApproval === undefined
            ? {}
            : { requireApproval: input.requireApproval }),
        })
        .pipe(Effect.mapError(toFailure));
      return {
        shares: created.shares,
        inviteLink: { shareId: created.shareId, url: yield* inviteUrl(created.token) },
      } satisfies Result;
    }
    case "create_guest_link": {
      const guests = yield* Effect.serviceOption(GuestShareService.GuestShareService);
      if (Option.isNone(guests)) return yield* invalid("Guest links are not available here.");
      const created = yield* guests.value.create({ threadId }).pipe(Effect.mapError(toFailure));
      return { guestLink: created } satisfies Result;
    }
    case "close_guest_link":
      yield* dispatch("thread.guest-share.close");
      return { guestLink: null } satisfies Result;
    case "dismiss_guest_message":
      yield* dispatch("thread.guest-message.dismiss");
      return {} satisfies Result;
    default:
      return yield* invalid(`Unknown action ${action}.`);
  }
});

const READS: ReadonlySet<string> = new Set(["list", "org_requests", "preview_invite"]);
/** Grants someone access or joins as the account: a full-access caller's, like settings. */
const GRANTS: ReadonlySet<string> = new Set([
  "share",
  "approve",
  "create_invite_link",
  "create_guest_link",
  "approve_org_request",
  "reject_org_request",
  "accept_invite",
]);
const THREAD_GRANTS: ReadonlySet<string> = new Set([
  "share",
  "approve",
  "create_invite_link",
  "create_guest_link",
]);

/** The thread a grant names stays within the caller's modes and link, as `writesThreads` checks. */
const checkTarget = Effect.fn("fwai.mcp.threadShares.checkTarget")(function* (
  caller: Caller,
  threadId: ThreadId | undefined,
) {
  if (threadId === undefined || threadId === caller.scope.thread?.threadId) return;
  const target = yield* caller.threads.getThreadShell(threadId).pipe(Effect.mapError(unavailable));
  if (target === null || target.deletedAt !== null) return;
  yield* assertTargetWithinLimits(caller.limits, target, caller.scope.client);
  yield* assertSameLink(caller, target);
});

/**
 * Reading needs no write access; granting access or joining needs a full-access caller; the
 * rest (revoke, reject, close, dismiss) only takes access away, so writing the thread is enough.
 */
export const threadSharesHandler = McpToolAccess.either(
  (input: FwaiThreadSharesToolInput) => READS.has(input.action ?? "list"),
  McpToolAccess.reads((input: FwaiThreadSharesToolInput) => run(input)),
  McpToolAccess.either(
    (input: FwaiThreadSharesToolInput) => GRANTS.has(input.action ?? "list"),
    McpToolAccess.writesEnvironment((input: FwaiThreadSharesToolInput, check) =>
      Effect.gen(function* () {
        const caller = yield* check;
        if (THREAD_GRANTS.has(input.action ?? "list")) yield* checkTarget(caller, input.threadId);
        return yield* run(input);
      }),
    ),
    McpToolAccess.writesThreads(
      (input: FwaiThreadSharesToolInput) => [input.threadId],
      (input) => run(input),
    ),
  ),
);
