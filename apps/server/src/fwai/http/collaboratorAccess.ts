import {
  AuthOrchestrationOperateScope,
  EnvironmentAuthenticatedPrincipal,
  type AuthAccountPrincipal,
  type OrchestrationV2ShellSnapshot,
  type ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import {
  failEnvironmentInternal,
  failEnvironmentNotFound,
  failEnvironmentScopeRequired,
} from "../../auth/http.ts";
import {
  isCollaboratorPrincipal,
  ThreadAccessPolicy,
} from "../../threadShare/ThreadAccessPolicy.ts";

/**
 * The HTTP side of thread sharing: a collaborator session reaches over HTTP exactly
 * what `ThreadAccessPolicy` lets it reach over WebSocket. The policy is looked up optionally so
 * upstream route tests need not provide it; without it a collaborator is refused, never let in.
 */

// Shared sessions never hold the owner's scopes, so name the one an owner session carries (as WS).
const ownerOnly = () => failEnvironmentScopeRequired(AuthOrchestrationOperateScope);

/** Owner-only routes (projects, pull requests, devices, preview): refuse collaborator sessions. */
export const rejectCollaboratorSession = (session: {
  readonly principal?: AuthAccountPrincipal | undefined;
}) => (isCollaboratorPrincipal(session.principal) ? ownerOnly() : Effect.void);

export const rejectCollaborator = Effect.flatMap(
  EnvironmentAuthenticatedPrincipal,
  rejectCollaboratorSession,
);

/** Thread routes: a thread not shared with the collaborator does not exist for it, as over WS. */
export const authorizeThreadRead = Effect.fn("fwai.http.authorizeThreadRead")(function* (
  threadId: ThreadId,
) {
  const { principal } = yield* EnvironmentAuthenticatedPrincipal;
  if (!isCollaboratorPrincipal(principal)) return;
  const policy = yield* Effect.serviceOption(ThreadAccessPolicy);
  const access = Option.isSome(policy) ? yield* policy.value.access(principal, threadId) : null;
  if (access === null) return yield* failEnvironmentNotFound("thread_not_found");
});

/** The shell snapshot through the WS shell subscription's filter: shared threads, their projects. */
export const filterShellSnapshot = Effect.fn("fwai.http.filterShellSnapshot")(function* (
  snapshot: OrchestrationV2ShellSnapshot,
) {
  const { principal } = yield* EnvironmentAuthenticatedPrincipal;
  if (!isCollaboratorPrincipal(principal)) return snapshot;
  const policy = yield* Effect.serviceOption(ThreadAccessPolicy);
  if (Option.isNone(policy)) return yield* ownerOnly();
  const filtered = yield* policy.value
    .filterShell(principal, Stream.make({ kind: "snapshot" as const, snapshot }))
    .pipe(Stream.runHead);
  if (Option.isNone(filtered) || filtered.value.kind !== "snapshot") {
    return yield* failEnvironmentInternal("orchestration_snapshot_failed");
  }
  return filtered.value.snapshot;
});
