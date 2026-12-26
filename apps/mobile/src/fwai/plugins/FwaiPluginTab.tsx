// fwai: a plugin's tab. While its environment is away the tab stays in the bar and shows where
// the environment is; the plugin loads by itself once the environment's plugin list comes back.
import { useAtomValue } from "@effect/atom-react";
import {
  type FwaiPluginTabId,
  parseFwaiPluginTab,
} from "@t3tools/client-runtime/fwai/plugins/tabs";
import { useGT } from "gt-react-native";
import { View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { EmptyState } from "../../components/ui/EmptyState";
import { environmentCatalog } from "../../connection/catalog";
import { useWorkspaceTabControls } from "../../features/layout/workspace/WorkspaceTabsContext";
import { SettingsScreen } from "../../features/settings/components/SettingsScreen";
import { useChatTopInset } from "../chat/chatTopInset";
import { environmentPresentations } from "../../state/presentation";
import { fwaiPluginSymbol } from "./fwaiPluginIcons";
import { FwaiPluginWebView, openableFwaiPlugin } from "./FwaiPluginWebView";
import { fwaiLivePluginsAtom, useFwaiPluginTabs } from "./pluginState";

export function FwaiPluginTab(props: { readonly tab: FwaiPluginTabId }) {
  const gt = useGT();
  const { environmentId, pluginId } = parseFwaiPluginTab(props.tab)!;
  const entry = useFwaiPluginTabs().find((candidate) => candidate.tabId === props.tab);
  const plugins = useAtomValue(fwaiLivePluginsAtom(environmentId));
  const phase = useAtomValue(environmentPresentations.connectionPhaseAtom(environmentId));
  const environment =
    useAtomValue(environmentCatalog.catalogValueAtom).entries.get(environmentId)?.target.label ??
    environmentId;
  const label = entry?.label ?? pluginId;
  const name = entry?.name ?? pluginId;
  const plugin = openableFwaiPlugin(plugins?.find((candidate) => candidate.id === pluginId));
  const connecting = phase === "connecting" || phase === "reconnecting";
  // The page has no scroll view for the header and the tab bar to inset, so it keeps clear of both.
  const { topInset } = useChatTopInset();
  const bottomClearance = useWorkspaceTabControls()?.bottomClearance ?? 0;

  return (
    <SettingsScreen title={label} workspaceRoot>
      {plugin !== null ? (
        <View style={{ flex: 1, paddingTop: topInset, paddingBottom: bottomClearance }}>
          <FwaiPluginWebView
            key={`${environmentId}:${plugin.id}:${plugin.activeRevision}`}
            environmentId={environmentId}
            plugin={plugin}
            name={name}
          />
        </View>
      ) : (
        <View className="flex-1 items-center justify-center">
          <SymbolView
            name={fwaiPluginSymbol(entry?.icon)}
            size={36}
            tintColorClassName="accent-icon-muted"
          />
          <EmptyState
            variant="plain"
            title={
              plugins !== null
                ? gt`${{ name }} is not available`
                : connecting
                  ? gt`Connecting to ${{ environment }}…`
                  : gt`${{ environment }} is offline`
            }
            detail={
              plugins !== null
                ? gt`Turn it on again on ${{ environment }} to use it here.`
                : gt`${{ name }} opens once ${{ environment }} is back.`
            }
          />
        </View>
      )}
    </SettingsScreen>
  );
}
