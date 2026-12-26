// fwai: the plugin RPCs, spread into FwaiWsHandlers. Owner only: the scopes, ThreadAccessPolicy
// (none is on its collaborator allowlist) and the services themselves keep collaborators out.
import { FWAI_PLUGIN_WS_METHODS as M } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { FwaiPluginBridgeService } from "./FwaiPluginBridgeService.ts";
import { FwaiPluginService, type PluginCaller } from "./FwaiPluginService.ts";

export const makePluginWsHandlers = Effect.fn("FwaiPluginWsHandlers.make")(function* (
  caller: PluginCaller,
) {
  const plugins = yield* FwaiPluginService;
  const bridge = yield* FwaiPluginBridgeService;
  return {
    [M.pluginsPrepareZipUpload]: (input: { readonly sizeBytes: number }) =>
      plugins.prepareZipUpload(caller, input),
    [M.pluginsInspectSource]: (input: Parameters<typeof plugins.inspectSource>[1]) =>
      plugins.inspectSource(caller, input),
    [M.pluginsConfirmInstall]: (input: Parameters<typeof plugins.confirmInstall>[1]) =>
      plugins.confirmInstall(caller, input),
    [M.pluginsInspectPendingRevision]: (input: { readonly pluginId: string }) =>
      plugins.inspectPendingRevision(caller, input),
    [M.pluginsApprovePendingRevision]: (
      input: Parameters<typeof plugins.approvePendingRevision>[1],
    ) => plugins.approvePendingRevision(caller, input),
    [M.pluginsDiscardPendingRevision]: (input: { readonly pluginId: string }) =>
      plugins.discardPendingRevision(caller, input),
    [M.pluginsSetEnabled]: (input: { readonly pluginId: string; readonly enabled: boolean }) =>
      plugins.setEnabled(caller, input),
    [M.pluginsUninstall]: (input: { readonly pluginId: string }) =>
      plugins.uninstall(caller, input),
    [M.pluginsSubscribe]: (input: { readonly pluginId?: string | undefined }) =>
      plugins.subscribe(caller, input),
    [M.pluginsList]: (_input: object) => plugins.list(caller),
    [M.pluginsBridgeRead]: (input: Parameters<typeof bridge.read>[1]) => bridge.read(caller, input),
    [M.pluginsBridgeWrite]: (input: Parameters<typeof bridge.write>[1]) =>
      bridge.write(caller, input),
    [M.pluginsBridgeModelGenerate]: (input: Parameters<typeof bridge.generate>[1]) =>
      bridge.generate(caller, input),
  };
});
