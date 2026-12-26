import { DEFAULT_CHAT_BOT_MACHINE_CEILING, type FwaiPermissionId } from "@t3tools/contracts";
import { FWAI_RUN_ON_LOCAL_TOOL } from "@t3tools/shared/fwaiMcpNames";
import { PEER_LINK_MCP_TOOLS } from "@t3tools/shared/fwaiPeerLinks";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { FWAI_PEER_LINKS } from "../../../fwai/fwaiFeatures.ts";
import * as LocalExecService from "../../../fwai/localExec/LocalExecService.ts";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { isGroupChatCaller } from "../chatBotCaller.ts";
import { isOtherAccountRun } from "../collaboratorGate.ts";
import * as GroupChatGate from "../groupChatGate.ts";
import * as ModeGate from "../modeGate.ts";
import { type CallerView, FWAI_TOOL_PERMISSIONS_TOOL, lookupTools } from "./lookup.ts";
import { ToolPermissionsToolkit } from "./tools.ts";

/** The caller as the gate its calls go through sees it now. */
export const callerView = Effect.fn("FwaiToolPermissions.callerView")(function* (
  scope: McpInvocationContext.McpInvocationScope,
) {
  const services = yield* GroupChatGate.groupChatGateServices;
  const modes = yield* ModeGate.callerModes(scope, services);
  const cloud = yield* LocalExecService.isCloudEnvironment.pipe(
    Effect.orElseSucceed(() => undefined),
  );
  // As toolRegistration's `layerDisabledMcpTools` leaves them unregistered.
  const disabled = new Set<string>([
    ...(FWAI_PEER_LINKS ? [] : PEER_LINK_MCP_TOOLS),
    ...(cloud === false ? [FWAI_RUN_ON_LOCAL_TOOL] : []),
  ]);
  if (isGroupChatCaller(scope)) {
    const row = yield* GroupChatGate.deliveryOf(scope, services);
    const { held, ownerAsked } = yield* GroupChatGate.groupRunHeld(row, services);
    const requestable = yield* GroupChatGate.runRequestable(held, row, services);
    const ceiling: ReadonlyArray<FwaiPermissionId> =
      row !== undefined && Option.isSome(services.grants)
        ? (yield* services.grants.value.ceiling).ceiling.fwai
        : DEFAULT_CHAT_BOT_MACHINE_CEILING.fwai;
    const unreadable = modes === "unreadable";
    // As the gate judges a call: modes that failed to read count as plan mode with nobody there.
    return {
      kind: "groupBot",
      disabled,
      held,
      ownerAsked,
      broadestRuntimeMode: scope.runtimeModeCeiling,
      requestable,
      ceiling: new Set(ceiling),
      runtimeMode: scope.fwaiRun?.groupChat?.runtimeMode,
      interactionMode: unreadable ? undefined : modes?.interactionMode,
      unattended:
        row?.envelope.trigger.kind === "schedule" || (!unreadable && modes?.unattended === true),
      modesUnreadable: unreadable,
      subagent: scope.thread?.subagent === true,
      mainRun: scope.fwaiRun?.botDeliveryId !== undefined,
      scheduled: row?.envelope.trigger.kind === "schedule",
      reachesElsewhere: (name, args) => GroupChatGate.reachesElsewhere(name, args, scope),
    } satisfies CallerView;
  }
  return {
    kind: isOtherAccountRun(scope)
      ? "collaborator"
      : scope.thread === undefined
        ? "client"
        : "owner",
    disabled,
    modes,
    subagent: ModeGate.borrowsClient(scope),
    broadestRuntimeMode: scope.runtimeModeCeiling,
    readOnly: scope.thread === undefined && scope.client?.access === "read-only",
    originClient: scope.fwaiRun?.originClientSessionId !== undefined,
    providerInstanceId: scope.thread?.providerInstanceId,
    environmentId: scope.environmentId,
    // Unknown counts as the cloud, as the gate's self-protection does.
    cloudEnvironment: cloud !== false,
  } satisfies CallerView;
});

export const layer = McpToolAccess.toLayer(ToolPermissionsToolkit, {
  [FWAI_TOOL_PERMISSIONS_TOOL]: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      return lookupTools(yield* callerView(scope), input.tools);
    }),
  ),
});
