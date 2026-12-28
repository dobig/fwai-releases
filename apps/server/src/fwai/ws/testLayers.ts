import { EMPTY_PERSONAL_AGENT_PERMISSIONS } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ChatBotBindings from "../../chatBot/ChatBotBindings.ts";
import * as FwaiAttestation from "../../fwaiGateway/FwaiAttestation.ts";
import * as FwaiGatewayAuth from "../../fwaiGateway/FwaiGatewayAuth.ts";
import * as LinkService from "../../link/LinkService.ts";
import * as PersonalAgentService from "../../personalAgent/PersonalAgentService.ts";
import * as ThreadAccessPolicy from "../../threadShare/ThreadAccessPolicy.ts";
import * as FwaiClientActions from "../clientActions/FwaiClientActions.ts";
import * as FwaiDesktopCalls from "../desktop/FwaiDesktopCalls.ts";
import * as FwaiClientPreferences from "../clientPreferences/FwaiClientPreferences.ts";
import * as FwaiLocalDevice from "../localDevice/FwaiLocalDevice.ts";
import * as LocalExecHub from "../localExec/LocalExecHub.ts";
import * as LocalExecService from "../localExec/LocalExecService.ts";
import * as FwaiLocalSync from "../localSync/FwaiLocalSync.ts";
import * as FwaiNotificationCenter from "../notifications/FwaiNotificationCenter.ts";
import * as FwaiSyncBarrier from "../sync/FwaiSyncBarrier.ts";
import * as FwaiSyncManageHub from "../sync/FwaiSyncManageHub.ts";
import * as FwaiSyncSnapshots from "../sync/FwaiSyncSnapshots.ts";
import * as ThreadCopy from "../threadCopy/ThreadCopy.ts";
import * as ThreadShareService from "../../threadShare/ThreadShareService.ts";
import * as VaultService from "../../vault/VaultService.ts";
import * as VaultEntrySync from "../../vault/sync/VaultEntrySync.ts";
import * as VaultSyncKeys from "../../vault/sync/VaultSyncKeys.ts";

/** Stand-ins for the services fwai's ws handlers need, for tests that do not call them. */
export const layerUnusedFwaiWsServices = Layer.mergeAll(
  Layer.mock(FwaiGatewayAuth.FwaiGatewayAuth)({}),
  Layer.mock(ChatBotBindings.ChatBotBindings)({}),
  Layer.mock(FwaiAttestation.FwaiAttestation)({}),
  Layer.mock(LinkService.LinkService)({}),
  Layer.mock(PersonalAgentService.PersonalAgentService)({
    isRequestThread: () => false,
    // The server config names the agent's project; this environment has no agent.
    getState: Effect.succeed({
      enabled: false,
      relayLinked: false,
      agentEnvironmentId: null,
      threadId: null,
      projectId: null,
      providerInstanceId: null,
      modelSelection: null,
      permissions: EMPTY_PERSONAL_AGENT_PERMISSIONS,
      instructions: "",
    }),
  }),
  Layer.mock(VaultService.VaultService)({}),
  Layer.mock(VaultSyncKeys.VaultSyncKeys)({}),
  Layer.mock(VaultEntrySync.VaultEntrySync)({}),
  Layer.mock(ThreadShareService.ThreadShareService)({}),
  Layer.mock(ThreadCopy.ThreadCopy)({}),
  Layer.mock(FwaiSyncBarrier.FwaiSyncBarrier)({}),
  Layer.mock(FwaiSyncManageHub.FwaiSyncManageHub)({}),
  Layer.mock(FwaiLocalDevice.FwaiLocalDevice)({ deviceId: null }),
  Layer.mock(LocalExecService.LocalExecService)({}),
  Layer.mock(FwaiLocalSync.FwaiLocalSync)({}),
  Layer.mock(LocalExecHub.LocalExecHub)({}),
  Layer.mock(FwaiNotificationCenter.FwaiNotificationCenter)({}),
  Layer.mock(FwaiDesktopCalls.FwaiDesktopCalls)({}),
  Layer.mock(FwaiClientActions.FwaiClientActions)({}),
  Layer.mock(FwaiClientPreferences.FwaiClientPreferences)({
    connect: () => Effect.succeed({ report: () => Effect.void }),
  }),
  Layer.mock(FwaiSyncSnapshots.FwaiSyncSnapshots)({ enabled: false }),
  Layer.mock(ThreadAccessPolicy.ThreadAccessPolicy)({
    authorizeCall: () => Effect.void,
    runCeiling: () => Effect.succeed(null),
  }),
);
