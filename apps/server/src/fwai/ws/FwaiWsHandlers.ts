import {
  type AuthAccountPrincipal,
  type AuthSessionId,
  FWAI_WS_METHODS,
  FWAI_WS_RPCS,
  type OrchestrationV2ShellStreamItem,
  RpcScopeAuthorization,
  type VaultSyncStatus,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as Stream from "effect/Stream";
import { RpcGroup } from "effect/rpc";

import * as ChatBotBindings from "../../chatBot/ChatBotBindings.ts";
import * as FwaiAttestation from "../../fwaiGateway/FwaiAttestation.ts";
import * as FwaiGatewayAuth from "../../fwaiGateway/FwaiGatewayAuth.ts";
import * as LinkService from "../../link/LinkService.ts";
import { RpcInstrumentation } from "../../observability/RpcInstrumentation.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as ThreadMessageIntake from "../../orchestration-v2/ThreadMessageIntake.ts";
import * as PersonalAgentService from "../../personalAgent/PersonalAgentService.ts";
import type * as PreviewManager from "../../preview/Manager.ts";
import * as SecretRequests from "../../secrets/SecretRequests.ts";
import * as ThreadAccessPolicy from "../../threadShare/ThreadAccessPolicy.ts";
import * as ThreadCopy from "../threadCopy/ThreadCopy.ts";
import * as ThreadShareService from "../../threadShare/ThreadShareService.ts";
import * as VaultRequestMatches from "../../vault/VaultRequestMatches.ts";
import * as VaultService from "../../vault/VaultService.ts";
import * as VaultEntrySync from "../../vault/sync/VaultEntrySync.ts";
import * as VaultSyncKeys from "../../vault/sync/VaultSyncKeys.ts";

// Same middleware as ws.ts's ServerWsRpcGroup, so these handlers spread into its `of`.
const FwaiWsRpcGroup = RpcGroup.make(...FWAI_WS_RPCS)
  .middleware(RpcScopeAuthorization)
  .middleware(RpcInstrumentation);

const M = FWAI_WS_METHODS;

/** fwai's WebSocket handlers and the hooks ws.ts applies to upstream handlers. */
export const make = Effect.fn("FwaiWsHandlers.make")(function* (session: {
  readonly principal?: AuthAccountPrincipal | undefined;
  readonly sessionId: AuthSessionId;
}) {
  const principal = session.principal;
  const caller = { principal, sessionId: session.sessionId };
  const links = yield* LinkService.LinkService;
  const personalAgent = yield* PersonalAgentService.PersonalAgentService;
  const chatBots = yield* ChatBotBindings.ChatBotBindings;
  const secretRequests = yield* SecretRequests.SecretRequests;
  const vault = yield* VaultService.VaultService;
  const vaultSyncKeys = yield* VaultSyncKeys.VaultSyncKeys;
  const vaultEntrySync = yield* VaultEntrySync.VaultEntrySync;
  const withUploadState = <E>(status: Effect.Effect<VaultSyncStatus, E>) =>
    Effect.zipWith(status, vaultEntrySync.uploadState(), (membership, upload) => ({
      ...membership,
      ...upload,
    }));
  const vaultMatchesContext = yield* Effect.context<
    | VaultService.VaultService
    | ThreadManagementService.ThreadManagementService
    | PreviewManager.PreviewManager
  >();
  const threadShares = yield* ThreadShareService.ThreadShareService;
  const threadAccess = yield* ThreadAccessPolicy.ThreadAccessPolicy;
  const fwaiGatewayAuth = yield* FwaiGatewayAuth.FwaiGatewayAuth;
  const fwaiAttestation = yield* FwaiAttestation.FwaiAttestation;
  const threadCopy = yield* ThreadCopy.ThreadCopy;

  const handlers = FwaiWsRpcGroup.of({
    [M.linksSubscribe]: (_input) => links.subscribe,
    [M.linksCreate]: (input) => links.create(input),
    [M.linksSetMember]: (input) => links.setMember(input),
    [M.linksRemoveMember]: (input) => links.removeMember(input),
    [M.linksPause]: (input) => links.pause(input),
    [M.linksResume]: (input) => links.resume(input),
    [M.linksEnd]: (input) => links.end(input),
    [M.linksStopTask]: (input) =>
      links.stopTask({
        requesterThreadId: input.threadId,
        taskId: input.taskId,
        stoppedBy: LinkService.userStopper,
      }),
    [M.linksGetChain]: (input) => links.getChain(input.chainId),
    [M.personalAgentGetState]: (_input) => personalAgent.getState,
    [M.personalAgentSetEnabled]: (input) => personalAgent.setEnabled(input),
    [M.personalAgentSetPermissions]: (input) => personalAgent.setPermissions(input),
    [M.personalAgentConfigure]: (input) => personalAgent.configure(input),
    [M.personalAgentAsk]: (input) =>
      personalAgent.ask(input).pipe(Effect.map((request) => ({ request }))),
    [M.chatBotsState]: (_input) => chatBots.state,
    [M.chatBotsBind]: (input) => chatBots.bind(input),
    [M.chatBotsUnbind]: (input) => chatBots.unbind(input),
    [M.chatBotsSubscribe]: (_input) => chatBots.changes,
    [M.threadShareGrant]: (input) =>
      Effect.annotateCurrentSpan({ "orchestration_v2.thread_id": input.threadId }).pipe(
        Effect.andThen(threadShares.grant(input)),
      ),
    [M.threadShareRevoke]: (input) =>
      Effect.annotateCurrentSpan({ "orchestration_v2.thread_id": input.threadId }).pipe(
        Effect.andThen(threadShares.revoke(input)),
      ),
    [M.threadShareDecide]: (input) =>
      Effect.annotateCurrentSpan({ "orchestration_v2.thread_id": input.threadId }).pipe(
        Effect.andThen(threadShares.decide(input)),
      ),
    [M.threadShareCreateLink]: (input) =>
      Effect.annotateCurrentSpan({ "orchestration_v2.thread_id": input.threadId }).pipe(
        Effect.andThen(threadShares.createLink(input)),
      ),
    [M.threadShareList]: (input) =>
      Effect.annotateCurrentSpan({ "orchestration_v2.thread_id": input.threadId }).pipe(
        Effect.andThen(threadShares.list(input.threadId)),
      ),
    [M.threadCopyExport]: (input) =>
      Effect.annotateCurrentSpan({ "orchestration_v2.thread_id": input.threadId }).pipe(
        Effect.andThen(threadCopy.exportThread(caller, input)),
      ),
    [M.threadCopyPrepareUpload]: (input) => threadCopy.prepareUpload(caller, input),
    [M.threadCopyImport]: (input) => threadCopy.importThread(caller, input),
    [M.secretsAnswerVaultApproval]: (input) =>
      Effect.annotateCurrentSpan({ "orchestration_v2.thread_id": input.threadId }).pipe(
        Effect.andThen(secretRequests.answerVaultApproval(input)),
      ),
    [M.vaultList]: (_input) => vault.list(),
    [M.vaultCreate]: (input) => vault.create(input),
    [M.vaultUpdate]: (input) => vault.update(input),
    [M.vaultDelete]: (input) => vault.delete(input.id),
    [M.vaultMatchesForRequest]: (input) =>
      VaultRequestMatches.matchesForRequest(input).pipe(Effect.provide(vaultMatchesContext)),
    [M.vaultUsePreviousVersion]: (input) => vaultEntrySync.usePreviousVersion(input.id),
    [M.vaultSyncStatus]: (_input) => withUploadState(vaultSyncKeys.status()),
    [M.vaultSyncJoin]: (_input) => withUploadState(vaultSyncKeys.join()),
    [M.vaultSyncLeave]: (_input) => withUploadState(vaultSyncKeys.leave()),
    [M.vaultSyncTurnOff]: (_input) => withUploadState(vaultSyncKeys.turnOff()),
    [M.vaultSyncRotate]: (_input) => withUploadState(vaultSyncKeys.rotate()),
    [M.vaultSyncRevoke]: (input) => withUploadState(vaultSyncKeys.revoke(input.environmentId)),
    [M.fwaiGatewaySubscribe]: () => fwaiGatewayAuth.state,
    [M.fwaiGatewayConnect]: () => fwaiGatewayAuth.connect,
    [M.fwaiGatewayDisconnect]: () => fwaiGatewayAuth.disconnect,
    [M.fwaiAttestationRegistration]: () => fwaiAttestation.registration,
    [M.fwaiAttestationReport]: (input) => fwaiAttestation.report(input),
  });

  /** Stamps the session's account as a message's author, capped by a collaborator's run ceiling. */
  const dispatchCommand = (
    ...[command, ...rest]: Parameters<typeof ThreadMessageIntake.dispatchCommand>
  ) =>
    (command.type === "message.dispatch"
      ? threadAccess.runCeiling(principal, command.threadId)
      : Effect.succeed(null)
    ).pipe(
      Effect.flatMap((runtimeModeCeiling) =>
        ThreadMessageIntake.dispatchCommand(
          ThreadManagementService.withMessageAuthor(
            command,
            principal,
            runtimeModeCeiling ?? undefined,
          ),
          ...rest,
        ),
      ),
    );

  /** A collaborator sees only the threads and projects shared with them. */
  const filterShell = <E, R>(shell: Stream.Stream<OrchestrationV2ShellStreamItem, E, R>) =>
    ThreadAccessPolicy.isCollaboratorPrincipal(principal)
      ? threadAccess.filterShell(principal, shell)
      : shell;

  return { handlers, dispatchCommand, filterShell };
});
