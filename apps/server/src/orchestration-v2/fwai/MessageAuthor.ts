import type {
  AuthAccountPrincipal,
  OrchestrationV2Command,
  OrchestrationV2Run,
  RuntimeMode,
} from "@t3tools/contracts";

import { isCollaboratorPrincipal } from "../../threadShare/ThreadAccessPolicy.ts";

/**
 * Records who sent a client message, the account its run acts for, the mode it may not exceed and
 * the owner session it came from. Only the server sets these, from the session; a client cannot
 * claim any of them.
 */
export function withMessageAuthor(
  command: OrchestrationV2Command,
  principal: AuthAccountPrincipal | undefined,
  runtimeModeCeiling?: RuntimeMode,
  sessionId?: string,
): OrchestrationV2Command {
  // Only the owner's own clients act for its tools; a collaborator's message borrows no client.
  const originClient =
    sessionId === undefined || isCollaboratorPrincipal(principal)
      ? {}
      : { originClientSessionId: sessionId };
  if (command.type === "thread.create" && command.initialMessage !== undefined) {
    const {
      actingAccountId: _claimedActing,
      runtimeModeCeiling: _claimedCeiling,
      originClientSessionId: _claimedOrigin,
      ...initialMessage
    } = command.initialMessage;
    return { ...command, initialMessage: { ...initialMessage, ...originClient } };
  }
  if (command.type === "thread.metadata.update") {
    const {
      continuationActingAccountId: _claimedContinuation,
      continuationOriginBotDeliveryId: _claimedOrigin,
      continuationBotDeliveryId: _claimedDelivery,
      continuationRuntimeModeCeiling: _claimedContinuationCeiling,
      continuationOriginClientSessionId: _claimedContinuationClient,
      fwaiGroupBot: _claimedGroupBot,
      ...metadata
    } = command;
    return metadata;
  }
  if (command.type === "delegated_task.request") {
    const {
      actingAccountId: _claimedActing,
      runtimeModeCeiling: _claimedCeiling,
      originBotDeliveryId: _claimedOrigin,
      ...delegated
    } = command;
    return delegated;
  }
  if (command.type !== "message.dispatch") return command;
  const {
    authorAccountId: _claimedAuthor,
    runtimeModeCeiling: _claimedCeiling,
    actingAccountId: _claimedActing,
    originBotDeliveryId: _claimedOrigin,
    botDeliveryId: _claimedDelivery,
    originClientSessionId: _claimedClient,
    ...rest
  } = command;
  return {
    ...rest,
    ...(principal === undefined ? {} : { authorAccountId: principal.accountId }),
    // The owner's relay sessions carry its account too; only a collaborator's run records one.
    ...(isCollaboratorPrincipal(principal) ? { actingAccountId: principal.accountId } : {}),
    ...(runtimeModeCeiling === undefined ? {} : { runtimeModeCeiling }),
    ...originClient,
  };
}

/** Whether a run acts for the environment owner, which is what vault access keys on. */
export const isOwnerRun = (run: Pick<OrchestrationV2Run, "actingAccountId">): boolean =>
  run.actingAccountId === undefined;
