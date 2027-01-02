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
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { RpcGroup } from "effect/rpc";

import * as ChatBotBindings from "../../chatBot/ChatBotBindings.ts";
import * as ChatBotGrants from "../../chatBot/ChatBotGrants.ts";
import * as FwaiAttestation from "../../fwaiGateway/FwaiAttestation.ts";
import * as FwaiGatewayAuth from "../../fwaiGateway/FwaiGatewayAuth.ts";
import * as LinkService from "../../link/LinkService.ts";
import { RpcInstrumentation } from "../../observability/RpcInstrumentation.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as ThreadMessageIntake from "../../orchestration-v2/ThreadMessageIntake.ts";
import * as JobAsks from "../../personalAgent/jobs/JobAsks.ts";
import * as JobFeed from "../../personalAgent/jobs/JobFeed.ts";
import * as PersonalAgentService from "../../personalAgent/PersonalAgentService.ts";
import type * as PreviewManager from "../../preview/Manager.ts";
import * as SecretRequests from "../../secrets/SecretRequests.ts";
import * as FwaiClientActions from "../clientActions/FwaiClientActions.ts";
import * as FwaiConfirmCards from "../confirmCards/FwaiConfirmCards.ts";
import * as FwaiDesktopCalls from "../desktop/FwaiDesktopCalls.ts";
import * as FwaiLocalDevice from "../localDevice/FwaiLocalDevice.ts";
import * as LocalExecHub from "../localExec/LocalExecHub.ts";
import * as LocalExecService from "../localExec/LocalExecService.ts";
import * as FwaiLocalSync from "../localSync/FwaiLocalSync.ts";
import * as FwaiNotificationCenter from "../notifications/FwaiNotificationCenter.ts";
import { makePluginWsHandlers } from "../plugins/pluginWsHandlers.ts";
import * as FwaiSyncBarrier from "../sync/FwaiSyncBarrier.ts";
import * as FwaiSyncManageHub from "../sync/FwaiSyncManageHub.ts";
import * as FwaiSyncSnapshots from "../sync/FwaiSyncSnapshots.ts";
import * as FwaiSyncSettle from "../sync/FwaiSyncSettle.ts";
import * as ThreadCopy from "../threadCopy/ThreadCopy.ts";
export { launchFields } from "../../orchestration-v2/fwai/fwaiFields.ts";
import { isCollaboratorPrincipal } from "../../threadShare/ThreadAccessPolicy.ts";
import * as ThreadShareService from "../../threadShare/ThreadShareService.ts";
import * as VaultRequestMatches from "../../vault/VaultRequestMatches.ts";
import * as VaultService from "../../vault/VaultService.ts";
import * as VaultEntrySync from "../../vault/sync/VaultEntrySync.ts";
import * as VaultSyncKeys from "../../vault/sync/VaultSyncKeys.ts";
import * as VaultSyncStatusView from "../../vault/sync/vaultSyncStatus.ts";
import * as FwaiClientPreferences from "../clientPreferences/FwaiClientPreferences.ts";
import type { FwaiSettingsClient } from "../clientPreferences/settingsRedaction.ts";
import { FwaiCallAuthorization } from "./FwaiCallAuthorization.ts";

// Same middleware as ws.ts's ServerWsRpcGroup, so these handlers spread into its `of`.
const FwaiWsRpcGroup = RpcGroup.make(...FWAI_WS_RPCS)
  .middleware(RpcScopeAuthorization)
  .middleware(RpcInstrumentation);

const M = FWAI_WS_METHODS;

/** Marks a collaborator's connection, so the settings it is sent leave out what the owner pushes. */
export function settingsClient<Client extends object>(
  client: Client,
  session: { readonly principal?: AuthAccountPrincipal | undefined },
): Client & FwaiSettingsClient {
  return isCollaboratorPrincipal(session.principal)
    ? { ...client, fwaiCollaborator: true }
    : client;
}

/** fwai's WebSocket handlers. */
export const make = Effect.fn("FwaiWsHandlers.make")(function* (session: {
  readonly principal?: AuthAccountPrincipal | undefined;
  readonly sessionId: AuthSessionId;
  readonly subject?: string;
}) {
  const principal = session.principal;
  const caller = { principal, sessionId: session.sessionId };
  const desktopCaller = { ...caller, subject: session.subject };
  const links = yield* LinkService.LinkService;
  const personalAgent = yield* PersonalAgentService.PersonalAgentService;
  const chatBots = yield* ChatBotBindings.ChatBotBindings;
  const chatBotGrants = yield* ChatBotGrants.ChatBotGrants;
  const secretRequests = yield* SecretRequests.SecretRequests;
  const vault = yield* VaultService.VaultService;
  const vaultSyncKeys = yield* VaultSyncKeys.VaultSyncKeys;
  const vaultEntrySync = yield* VaultEntrySync.VaultEntrySync;
  const withUploadState = <E>(status: Effect.Effect<VaultSyncStatus, E>) =>
    VaultSyncStatusView.withUploadState(vaultEntrySync, status);
  const vaultMatchesContext = yield* Effect.context<
    | VaultService.VaultService
    | ThreadManagementService.ThreadManagementService
    | PreviewManager.PreviewManager
  >();
  const threadShares = yield* ThreadShareService.ThreadShareService;
  const fwaiGatewayAuth = yield* FwaiGatewayAuth.FwaiGatewayAuth;
  const fwaiAttestation = yield* FwaiAttestation.FwaiAttestation;
  const threadCopy = yield* ThreadCopy.ThreadCopy;
  const syncBarrier = yield* FwaiSyncBarrier.FwaiSyncBarrier;
  const syncManage = yield* FwaiSyncManageHub.FwaiSyncManageHub;
  const syncSnapshots = yield* FwaiSyncSnapshots.FwaiSyncSnapshots;
  const syncSettle = yield* FwaiSyncSettle.FwaiSyncSettle;
  const localDevice = yield* FwaiLocalDevice.FwaiLocalDevice;
  const localExec = yield* LocalExecService.LocalExecService;
  const localSync = yield* FwaiLocalSync.FwaiLocalSync;
  const localExecHub = yield* LocalExecHub.LocalExecHub;
  const notifications = yield* FwaiNotificationCenter.FwaiNotificationCenter;
  const desktopCalls = yield* FwaiDesktopCalls.FwaiDesktopCalls;
  const clientActions = yield* FwaiClientActions.FwaiClientActions;
  const confirmCards = yield* FwaiConfirmCards.FwaiConfirmCards;
  const jobs = yield* JobFeed.JobFeed;
  const jobAsks = yield* JobAsks.JobAsks;
  // This connection's client reports, dropped when it closes.
  const clientPreferences = yield* (yield* FwaiClientPreferences.FwaiClientPreferences).connect(
    caller,
  );
  const cloud = yield* LocalExecService.isCloudEnvironment.pipe(Effect.orDie);
  const pluginHandlers = yield* makePluginWsHandlers(caller);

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
    [M.personalAgentEnableAutomatically]: (input) => personalAgent.enableAutomatically(input),
    [M.personalAgentSetPermissions]: (input) => personalAgent.setPermissions(input),
    [M.personalAgentConfigure]: (input) => personalAgent.configure(input),
    [M.personalAgentAsk]: (input) =>
      personalAgent.ask(input).pipe(Effect.map((request) => ({ request }))),
    [M.chatBotsState]: (_input) => chatBots.state,
    [M.chatBotsBind]: (input) => chatBots.bind(input),
    [M.chatBotsUnbind]: (input) => chatBots.unbind(input),
    [M.chatBotsSubscribe]: (_input) => chatBots.changes,
    [M.chatBotsDeliveryThread]: (input) => chatBots.deliveryThread(input),
    [M.chatBotsMachineCeiling]: () => chatBotGrants.ceiling,
    [M.chatBotsSetMachineCeiling]: (input) => chatBots.setMachineCeiling(input),
    [M.chatBotsAllowOnce]: (input) => chatBotGrants.allowOnce(input).pipe(Effect.as({})),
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
    [M.fwaiAttestationRegistration]: (input) => fwaiAttestation.registration(input.accountId),
    [M.fwaiAttestationReport]: (input) => fwaiAttestation.report(input),
    [M.fwaiSyncServe]: (input) => syncBarrier.serve(caller, input),
    [M.fwaiSyncReportFlush]: (input) => syncBarrier.reportFlush(caller, input),
    [M.fwaiSyncListBindings]: (_input) => syncBarrier.list,
    // Only the session serving the binding; ThreadAccessPolicy keeps collaborators out too.
    [M.fwaiSyncSettle]: (input) => syncSettle.settle(caller, input),
    // Owner only: the scopes, ThreadAccessPolicy and the hub itself keep collaborators out.
    [M.syncManageServe]: (input) => syncManage.serve(caller, input),
    [M.syncManageAnswer]: (input) => syncManage.answer(caller, input),
    [M.syncSnapshotsList]: (input) => syncSnapshots.list(input.root),
    [M.syncSnapshotsCreate]: (input) => syncSnapshots.create(input.root, "manual"),
    [M.syncSnapshotsFileVersions]: (input) => syncSnapshots.fileVersions(input.root, input.path),
    [M.syncSnapshotsRestore]: (input) => syncSnapshots.restore(input.snapshotId, input.paths),
    [M.localDeviceGetState]: (_input) => localDevice.state,
    [M.localDeviceSubscribe]: (_input) => localDevice.changes,
    [M.localDeviceSetEnabled]: (input) => localDevice.setEnabled(input.enabled),
    // This computer's own audit log; collaborators are refused by ThreadAccessPolicy.
    [M.localDeviceAuditList]: (input) => localDevice.auditList(input),
    // Collaborators reach the first three only on threads shared with them (ThreadAccessPolicy).
    [M.localExecCardsList]: (input) => localExec.listCards(input.threadId),
    [M.localExecCardsSubscribe]: (input) => localExec.subscribeCards(input.threadId),
    [M.localExecReadLog]: (input) => localExec.readLog(input),
    [M.localExecPendingApprovals]: (_input) => localExec.pendingApprovals,
    [M.localExecDecide]: (input) => localExec.decide(input),
    [M.localExecAbort]: (input) => localExec.abort(input),
    [M.localSyncSubscribe]: (_input) => localSync.updates,
    [M.localSyncCommand]: (input) => localSync.command(input),
    // The owner's local servers only: the scope and ThreadAccessPolicy keep everyone else out.
    [M.localExecServe]: (input) => localExecHub.serve(caller, input),
    [M.localExecReport]: (input) => localExecHub.report(caller, input),
    [M.localExecUpdateStatus]: (input) => localExecHub.updateStatus(caller, input),
    [M.localExecDevicesList]: (_input) =>
      localExecHub.devices.pipe(Effect.map((snapshot) => ({ ...snapshot, cloud }))),
    [M.localExecDevicesSubscribe]: (_input) =>
      localExecHub.devicesChanges.pipe(Stream.map((snapshot) => ({ ...snapshot, cloud }))),
    // Owner only: the scopes, ThreadAccessPolicy and the service itself keep collaborators out.
    [M.notificationsServe]: (input) => notifications.serve(caller, input),
    [M.notificationsReport]: (input) => notifications.report(caller, input),
    [M.notificationsAnswer]: (input) => notifications.answer(caller, input),
    [M.notificationsSubscribe]: (input) => notifications.subscribe(caller, input),
    [M.notificationsMarkRead]: (input) => notifications.markRead(caller, input),
    [M.notificationsClear]: (input) => notifications.clear(caller, input),
    [M.notificationsAct]: (input) => notifications.act(caller, input),
    // Only a desktop app on this computer: the service checks for its local session.
    [M.desktopServe]: (_input) => desktopCalls.serve(desktopCaller),
    [M.desktopRespond]: (input) => desktopCalls.respond(desktopCaller, input),
    // Owner only: ThreadAccessPolicy and the service keep collaborators out.
    [M.clientPreferencesReport]: (input) => clientPreferences.report(input),
    // Owner only: ThreadAccessPolicy and the service keep collaborators out.
    [M.clientActionsServe]: (input) => clientActions.serve(caller, input),
    [M.clientActionsRespond]: (input) => clientActions.respond(caller, input),
    // Owner only: ThreadAccessPolicy and the service keep collaborators out; no MCP tool answers.
    [M.confirmCardsSubscribe]: (_input) => confirmCards.subscribe(caller),
    [M.confirmCardsAnswer]: (input) => confirmCards.answer(caller, input),
    // The owner's only: collaborators are refused by ThreadAccessPolicy.
    [M.jobsSubscribe]: (_input) => jobs.subscribe,
    [M.jobsOlder]: (input) => jobs.older(input),
    [M.jobsGet]: (input) => jobs.get(input.job),
    [M.jobsApply]: (input) => jobs.apply(input, session.sessionId),
    [M.jobsAsks]: (_input) => jobAsks.subscribe,
    // Plugins: owner only (scopes, ThreadAccessPolicy and the services).
    ...pluginHandlers,
  });

  return { handlers };
});

/**
 * `filterShell` for a handler built without the session (upstream's shared orchestration read
 * layer): the connection's FwaiCallAuthorization filters it.
 */
export const filterShellForCaller = <E, R>(
  shell: Stream.Stream<OrchestrationV2ShellStreamItem, E, R>,
) =>
  Stream.unwrap(
    Effect.map(Effect.serviceOption(FwaiCallAuthorization), (authorization) =>
      Option.isSome(authorization) ? authorization.value.filterShell(shell) : shell,
    ),
  );

/**
 * `dispatchCommand` for a handler built without the session (upstream's dispatch layer): stamps the
 * connection's account and a collaborator's run ceiling. Claimed fields are stripped either way.
 */
export const dispatchCommandForCaller = (
  ...[command, ...rest]: Parameters<typeof ThreadMessageIntake.dispatchCommand>
) =>
  Effect.serviceOption(FwaiCallAuthorization).pipe(
    Effect.flatMap((authorization) =>
      Option.isNone(authorization)
        ? Effect.succeed(ThreadManagementService.withMessageAuthor(command, undefined, undefined))
        : (command.type === "message.dispatch" || command.type === "runtime-request.respond"
            ? authorization.value.runCeiling(command.threadId)
            : Effect.succeed(null)
          ).pipe(
            Effect.map((runtimeModeCeiling) =>
              ThreadManagementService.withMessageAuthor(
                command,
                authorization.value.principal,
                runtimeModeCeiling ?? undefined,
                authorization.value.sessionId,
              ),
            ),
          ),
    ),
    Effect.flatMap((stamped) => ThreadMessageIntake.dispatchCommand(stamped, ...rest)),
  );
