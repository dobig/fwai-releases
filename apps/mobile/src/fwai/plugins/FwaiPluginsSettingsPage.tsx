// fwai: Settings → Plugins on the phone. Lists the plugins of the account's own connected
// environments with Labs → Plugins on, by environment; reviews what an agent submitted, turns
// plugins on and off, discards a waiting update and uninstalls. It installs nothing from a file
// or a URL. A session without settings:write only sees the list.
import { useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, FwaiPluginSummary } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { RowPressable } from "../../components/ui/RowPressable";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { ThemedSwitch } from "../../components/ui/ThemedSwitch";
import { SettingsScreen } from "../../features/settings/components/SettingsScreen";
import { SettingsSection } from "../../features/settings/components/SettingsSection";
import { environmentCatalog } from "../../connection/catalog";
import { cn } from "../../lib/cn";
import { useAtomCommand } from "../../state/use-atom-command";
import { fwaiPluginSymbol } from "./fwaiPluginIcons";
import { FwaiPluginBadge } from "./FwaiPluginToolList";
import { fwaiPluginEnvironmentIdsAtom } from "./pluginManagementState";
import { fwaiLivePluginsAtom, fwaiPlugins } from "./pluginState";

const QUIET = { reportFailure: false } as const;

function failureText(result: AtomCommandResult<unknown, unknown>): string | null {
  if (result._tag === "Success" || isAtomCommandInterrupted(result)) return null;
  const error = squashAtomCommandFailure(result);
  return error instanceof Error && error.message.trim() !== "" ? error.message : String(error);
}

export function FwaiPluginsSettingsPage() {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const environmentIds = useAtomValue(fwaiPluginEnvironmentIdsAtom);
  return (
    <SettingsScreen title={gt`Plugins`}>
      <ScreenScrollView
        contentInsetAdjustmentBehavior="automatic"
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {environmentIds.length === 0 ? (
          <Text className="px-2 text-sm text-foreground-muted">
            {gt`Turn on Plugins for one of your environments in Labs.`}
          </Text>
        ) : (
          environmentIds.map((environmentId) => (
            <EnvironmentPlugins
              key={environmentId}
              environmentId={environmentId}
              titled={environmentIds.length > 1}
            />
          ))
        )}
      </ScreenScrollView>
    </SettingsScreen>
  );
}

function EnvironmentPlugins(props: {
  readonly environmentId: EnvironmentId;
  readonly titled: boolean;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const { environmentId } = props;
  const label = useAtomValue(environmentCatalog.catalogValueAtom).entries.get(environmentId)?.target
    .label;
  const plugins = useAtomValue(fwaiLivePluginsAtom(environmentId));
  const canManage = useAtomValue(fwaiPlugins.setEnabled.permissionAtom(environmentId));
  const setEnabled = useAtomCommand(fwaiPlugins.setEnabled, QUIET);
  const discardPending = useAtomCommand(fwaiPlugins.discardPendingRevision, QUIET);
  const uninstall = useAtomCommand(fwaiPlugins.uninstall, QUIET);
  const [busy, setBusy] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);

  const run = async (
    pluginId: string,
    title: string,
    task: () => Promise<AtomCommandResult<unknown, unknown>>,
  ) => {
    if (busy !== null) return;
    setBusy(pluginId);
    setFailure(null);
    const result = await task();
    setBusy(null);
    const text = failureText(result);
    if (text !== null) setFailure(`${title}: ${text}`);
  };

  const review = (plugin: FwaiPluginSummary) =>
    navigation.navigate("FwaiPluginReview", { environmentId, pluginId: plugin.id });

  const toggle = (plugin: FwaiPluginSummary, enabled: boolean) =>
    void run(plugin.id, gt`Could not change the plugin`, () =>
      setEnabled({ environmentId, input: { pluginId: plugin.id, enabled } }),
    );

  const discard = (plugin: FwaiPluginSummary) =>
    void run(plugin.id, gt`Could not discard the update`, () =>
      discardPending({ environmentId, input: { pluginId: plugin.id } }),
    );

  const remove = (plugin: FwaiPluginSummary, name: string) =>
    void Dialog.confirm({
      title: gt`Uninstall ${{ name }}?`,
      message: gt`Its data on this environment is deleted too.`,
      confirmText: gt`Uninstall`,
      destructive: true,
      onConfirm: () =>
        void run(plugin.id, gt`Could not uninstall ${{ name }}`, () =>
          uninstall({ environmentId, input: { pluginId: plugin.id } }),
        ),
    });

  const actions = (plugin: FwaiPluginSummary, name: string) =>
    void Dialog.choose(name, [
      ...(plugin.pendingRevision !== null
        ? [
            {
              text: gt({ context: "button, reviews a plugin update" })`Review`,
              onPress: () => review(plugin),
            },
            { text: gt`Discard the waiting update`, onPress: () => discard(plugin) },
          ]
        : []),
      { text: gt`Uninstall`, style: "destructive" as const, onPress: () => remove(plugin, name) },
    ]);

  return (
    <View className="gap-2">
      <SettingsSection {...(props.titled ? { title: label ?? environmentId } : {})}>
        {plugins === null ? (
          <Text className="px-4 py-3 text-sm text-foreground-muted">{gt`Loading plugins…`}</Text>
        ) : plugins.length === 0 ? (
          <Text className="px-4 py-3 text-sm text-foreground-muted">{gt`No plugins yet`}</Text>
        ) : (
          plugins.map((plugin, index) => (
            <PluginRow
              key={plugin.id}
              plugin={plugin}
              separated={index > 0}
              canManage={canManage}
              busy={busy === plugin.id}
              disabled={busy !== null}
              onToggle={(enabled) => toggle(plugin, enabled)}
              onPress={(name) => actions(plugin, name)}
              onReview={() => review(plugin)}
            />
          ))
        )}
      </SettingsSection>
      {failure === null ? null : (
        <Text accessibilityRole="alert" selectable className="px-2 text-sm text-danger-foreground">
          {failure}
        </Text>
      )}
    </View>
  );
}

function PluginRow(props: {
  readonly plugin: FwaiPluginSummary;
  readonly separated: boolean;
  readonly canManage: boolean;
  readonly busy: boolean;
  readonly disabled: boolean;
  readonly onToggle: (enabled: boolean) => void;
  readonly onPress: (name: string) => void;
  readonly onReview: () => void;
}) {
  const gt = useGT();
  const { plugin } = props;
  const manifest = plugin.manifest ?? plugin.pendingManifest;
  const name = manifest?.name ?? plugin.id;
  const pending = plugin.pendingRevision !== null;
  const label = plugin.manifest ? `${name} ${plugin.manifest.version}` : name;
  const status = pending ? (
    <View className="flex-row flex-wrap items-center gap-2 pt-1">
      <FwaiPluginBadge
        label={
          plugin.activeRevision === null || plugin.pendingManifest === null
            ? gt`Waiting for review`
            : gt`Update ${{ version: plugin.pendingManifest.version }} waiting`
        }
      />
      {props.canManage ? (
        <RowPressable
          accessibilityRole="button"
          accessibilityLabel={gt`Review ${{ name }}`}
          disabled={props.disabled}
          onPress={props.onReview}
          className="rounded-full bg-subtle px-3 py-1"
        >
          <Text className="font-t3-medium text-sm text-primary-text">
            {gt({ context: "button, reviews a plugin update" })`Review`}
          </Text>
        </RowPressable>
      ) : null}
    </View>
  ) : null;
  const layout = (
    <ListRowLayout
      leading={
        <SymbolView
          name={fwaiPluginSymbol(manifest?.icon)}
          size={22}
          tintColorClassName="accent-icon"
          type="monochrome"
        />
      }
      label={label}
      description={
        plugin.integrityError !== null
          ? gt`Its files changed on disk, so it no longer loads. Install it again.`
          : manifest?.description
      }
      meta={status}
      accessory={
        props.canManage ? (
          <View className="flex-row items-center gap-2">
            <ThemedSwitch
              accessibilityLabel={gt`Turn ${{ name }} on or off`}
              value={plugin.enabled}
              disabled={props.disabled || plugin.activeRevision === null}
              onValueChange={props.onToggle}
            />
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt`More for ${{ name }}`}
              accessibilityState={{ disabled: props.disabled, busy: props.busy }}
              disabled={props.disabled}
              onPress={() => props.onPress(name)}
              hitSlop={4}
              className="-mr-2 h-11 w-9 items-center justify-center active:opacity-60"
            >
              <SymbolView
                name="ellipsis"
                size={18}
                tintColorClassName="accent-icon"
                type="monochrome"
              />
            </Pressable>
          </View>
        ) : undefined
      }
    />
  );
  return (
    <View className={cn("bg-grouped-card", props.separated && "border-t border-border-subtle")}>
      {layout}
    </View>
  );
}
