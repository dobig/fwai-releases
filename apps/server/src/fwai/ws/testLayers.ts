import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ChatBotBindings from "../../chatBot/ChatBotBindings.ts";
import * as FwaiAttestation from "../../fwaiGateway/FwaiAttestation.ts";
import * as FwaiGatewayAuth from "../../fwaiGateway/FwaiGatewayAuth.ts";
import * as LinkService from "../../link/LinkService.ts";
import * as PersonalAgentService from "../../personalAgent/PersonalAgentService.ts";
import * as ThreadAccessPolicy from "../../threadShare/ThreadAccessPolicy.ts";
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
  Layer.mock(PersonalAgentService.PersonalAgentService)({ isRequestThread: () => false }),
  Layer.mock(VaultService.VaultService)({}),
  Layer.mock(VaultSyncKeys.VaultSyncKeys)({}),
  Layer.mock(VaultEntrySync.VaultEntrySync)({}),
  Layer.mock(ThreadShareService.ThreadShareService)({}),
  Layer.mock(ThreadCopy.ThreadCopy)({}),
  Layer.mock(ThreadAccessPolicy.ThreadAccessPolicy)({
    authorizeCall: () => Effect.void,
    runCeiling: () => Effect.succeed(null),
  }),
);
