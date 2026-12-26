import { useGT } from "gt-react-native";
import { OPTIONAL_NAVIGATION_ENTRIES } from "@t3tools/client-runtime/navigation-entries";
import { useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";
import { useAdaptiveWorkspaceLayout } from "../layout/adaptive-workspace-context";
import { Platform, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { moveNavigationTab } from "../layout/workspace/navigation-tab-order";
import { AppText as Text } from "../../components/ui/AppText";
import { IconButton } from "../../components/ui/IconButton";
import { Button } from "../../components/ui/Button";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { SymbolView } from "../../components/ui/AppSymbol";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import { useEnabledNavigationTabs } from "../layout/workspace/navigation-tabs";
import { useWorkspaceTabPresentation } from "../../fwai/plugins/fwaiWorkspaceTabs"; // fwai: plugins
import { useFwaiPluginTabIds } from "../../fwai/plugins/pluginState"; // fwai: plugins
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import * as FwaiNavigation from "../../fwai/chat/navigationSections"; // fwai: chat
import * as FwaiTabs from "../../fwai/inbox/inboxTabs"; // fwai: tabs hidden by default

export function SettingsNavigationRouteScreen() {
  const gt = useGT();
  const tabs = useWorkspaceTabPresentation(); // fwai: plugins
  const pluginTabs = useFwaiPluginTabIds(); // fwai: plugins
  const insets = useSafeAreaInsets();
  const order = FwaiNavigation.useListedNavigationTabs(); // fwai: the tabs the bar holds now
  const { layout } = useAdaptiveWorkspaceLayout();
  const capacity = Platform.OS === "android" && layout.usesSplitView ? 5 : 4;
  const enabled = useEnabledNavigationTabs();
  const preferences = useAtomValue(mobilePreferencesAtom);
  const hidden = FwaiTabs.fwaiHiddenByHand(
    AsyncResult.isSuccess(preferences) ? preferences.value : undefined,
    pluginTabs,
  ); // fwai: Pull requests, Issues and Usage hidden by default
  const sections = FwaiNavigation.useNavigationSectionCount(); // fwai: chat
  const customizable = FwaiNavigation.fwaiNavigationCustomizable(sections); // fwai: chat
  const tabOrder = FwaiNavigation.tabOrderFor(sections, order, pluginTabs); // fwai: chat
  const ready = AsyncResult.isSuccess(preferences) && !preferences.waiting;
  const save = useAtomCommand(saveMobilePreferences);
  return (
    <SettingsScreen title={gt`Navigation tabs`}>
      <ScreenScrollView
        contentInsetAdjustmentBehavior="automatic"
        contentContainerClassName="gap-4 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: insets.bottom + 24 }}
      >
        <Text className="px-2 text-sm text-foreground-muted">
          {customizable
            ? gt`Phones show the first four enabled sections; Android tablet rails show all enabled sections. Remaining sections appear at the top of Settings. Hidden sections appear only here. Settings always stays last. Saved on this device.`
            : gt`Choose which links appear in navigation. Settings always stays visible. Saved on this device.`}
        </Text>
        <SettingsSection title={customizable ? gt`Tab order` : gt`Navigation entries`}>
          {order
            .filter(
              (tab) => customizable || OPTIONAL_NAVIGATION_ENTRIES.some((entry) => entry === tab),
            )
            .map((tab, index) => (
              <View key={tab} className="flex-row items-center gap-3 px-4 py-3">
                <SymbolView
                  name={tabs.icon(tab)} // fwai: plugins
                  size={22}
                  tintColorClassName="accent-icon"
                />
                <View className="flex-1">
                  <Text>{tabs.label(tab)}</Text>
                  <Text className="text-xs text-foreground-muted">
                    {hidden.includes(tab)
                      ? gt({ context: "navigation tab visibility status" })`Hidden`
                      : !customizable
                        ? gt`Enabled`
                        : enabled.indexOf(tab) >= 0 && enabled.indexOf(tab) < capacity
                          ? gt`Tab ${{ position: enabled.indexOf(tab) + 1 }}`
                          : gt`In Settings`}
                  </Text>
                </View>
                <IconButton
                  icon={hidden.includes(tab) ? "eye.slash" : "eye"}
                  accessibilityLabel={
                    hidden.includes(tab)
                      ? gt`Show ${{ tab: tabs.label(tab) }}`
                      : gt`Hide ${{ tab: tabs.label(tab) }}`
                  }
                  disabled={!ready || FwaiNavigation.isLastShownTab(order, hidden, tab)} // fwai:
                  onPress={() => {
                    void save({
                      transform: (current) =>
                        FwaiTabs.fwaiToggleHiddenTab(current, tab, pluginTabs), // fwai:
                    });
                  }}
                />
                {customizable ? (
                  <>
                    <IconButton
                      icon="arrow.up"
                      accessibilityLabel={gt`Move ${{ tab: tabs.label(tab) }} up`}
                      disabled={!ready || index === 0}
                      onPress={() => {
                        void save({
                          transform: (current) => ({
                            navigationTabOrder: moveNavigationTab(
                              tabOrder(current.navigationTabOrder), // fwai: chat
                              tab,
                              index - 1,
                              pluginTabs, // fwai: plugins
                            ),
                          }),
                        });
                      }}
                    />
                    <IconButton
                      icon="arrow.down"
                      accessibilityLabel={gt`Move ${{ tab: tabs.label(tab) }} down`}
                      disabled={!ready || index === order.length - 1}
                      onPress={() => {
                        void save({
                          transform: (current) => ({
                            navigationTabOrder: moveNavigationTab(
                              tabOrder(current.navigationTabOrder), // fwai: chat
                              tab,
                              index + 1,
                              pluginTabs, // fwai: plugins
                            ),
                          }),
                        });
                      }}
                    />
                  </>
                ) : null}
              </View>
            ))}
        </SettingsSection>
        <Button
          label={gt`Reset tabs`}
          tone="text"
          disabled={!ready}
          onPress={() => {
            void save({
              navigationTabOrder: [],
              hiddenNavigationTabs: [],
              ...FwaiTabs.FWAI_NAVIGATION_TABS_RESET, // fwai:
            });
          }}
        />
      </ScreenScrollView>
    </SettingsScreen>
  );
}
