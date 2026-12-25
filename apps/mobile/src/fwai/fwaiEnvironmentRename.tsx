import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthSettingsWriteScope,
  ENVIRONMENT_NAME_MAX_LENGTH,
  type EnvironmentId,
} from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../components/ui/AppText";
import { Button } from "../components/ui/Button";
import { ScreenScrollView } from "../components/ui/ScreenScrollView";
import { SettingsRow } from "../features/settings/components/SettingsRow";
import { SettingsScreen } from "../features/settings/components/SettingsScreen";
import { SettingsSection } from "../features/settings/components/SettingsSection";
import { serverEnvironment } from "../state/server";
import { useEnvironmentScope } from "../state/session";
import { useAtomCommand } from "../state/use-atom-command";
import {
  useRemoteEnvironmentRuntime,
  useSavedRemoteConnection,
} from "../state/use-remote-environment-registry";
import { environmentRenameState } from "./fwaiEnvironmentRenameState";

/** The environment's server-side name, first in its Settings page's Connection section. */
export function FwaiEnvironmentNameRow({
  environmentId,
}: {
  readonly environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const label = useSavedRemoteConnection(environmentId)?.environmentLabel;
  if (label === undefined) return null;
  return (
    <SettingsRow
      icon="pencil"
      label={gt`Name`}
      value={label}
      onPress={() => navigation.navigate("SettingsEnvironmentRename", { environmentId })}
    />
  );
}

/** Renames an environment on its server, so every device shows the new name (web: RenameEnvironmentDialog). */
export function FwaiEnvironmentRenameRouteScreen({
  route,
}: StaticScreenProps<{ readonly environmentId: EnvironmentId }>) {
  const gt = useGT();
  const label = useSavedRemoteConnection(route.params.environmentId)?.environmentLabel;
  return (
    <SettingsScreen title={gt`Rename environment`}>
      {label === undefined ? (
        <Text className="px-7 pt-4 text-base text-foreground-muted">
          <T>This environment is no longer saved on this device.</T>
        </Text>
      ) : (
        <RenameForm environmentId={route.params.environmentId} label={label} />
      )}
    </SettingsScreen>
  );
}

function RenameForm({
  environmentId,
  label,
}: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}) {
  const gt = useGT();
  const m = useMessages();
  const insets = useSafeAreaInsets();
  const navigation = useNavigation();
  const runtime = useRemoteEnvironmentRuntime(environmentId);
  const canWriteSettings = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: "environment rename",
  });
  // Follows the live name until edited, so a rename from another device is not undone here.
  const [draft, setDraft] = useState<string | null>(null);
  const name = draft ?? label;
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { block, canSave } = environmentRenameState({
    connected: runtime?.connectionState === "connected",
    serverConfig: runtime?.serverConfig ?? null,
    canWriteSettings,
    label,
    name,
    saving,
  });
  const blockMessage =
    block === "disconnected"
      ? gt`Connect to this environment to rename it.`
      : block === "outdated"
        ? gt`Update ${{ product: "T3 Code" }} on this environment to rename it.`
        : block === "readOnly"
          ? gt`Your session on this environment cannot change its settings.`
          : null;

  const save = async () => {
    if (!canSave) return;
    setSaving(true);
    setError(null);
    // An empty name gives the environment its machine's name; the server pushes it to every device.
    const result = await updateSettings({
      environmentId,
      input: { patch: { environmentName: name.trim() } },
    });
    setSaving(false);
    if (result._tag === "Success") {
      if (navigation.isFocused()) navigation.goBack();
    } else if (!isAtomCommandInterrupted(result)) {
      const cause = squashAtomCommandFailure(result);
      setError(
        cause instanceof Error
          ? (errorDisplayMessage(cause, m) ?? cause.message)
          : gt`The action could not be completed. Try again.`,
      );
    }
  };

  return (
    <ScreenScrollView
      className="flex-1"
      contentInsetAdjustmentBehavior="automatic"
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode="on-drag"
      contentContainerClassName="gap-6 px-5 pt-4"
      contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
    >
      <View className="gap-2">
        <SettingsSection>
          <View className="px-4 py-3">
            <TextInput
              accessibilityLabel={gt`Name`}
              value={name}
              onChangeText={(text) => {
                setDraft(text === label ? null : text);
                setError(null);
              }}
              placeholder={gt`Machine name`}
              placeholderTextColorClassName="accent-foreground-muted"
              maxLength={ENVIRONMENT_NAME_MAX_LENGTH}
              editable={!saving && block === null}
              autoFocus={block === null}
              autoCorrect={false}
              clearButtonMode="while-editing"
              returnKeyType="done"
              onSubmitEditing={() => void save()}
              // dir="auto": a right-to-left name reads in its own direction.
              style={{ writingDirection: "auto" }}
              className={
                block === null
                  ? "min-h-8 font-sans text-base text-foreground"
                  : "min-h-8 font-sans text-base text-foreground-muted"
              }
            />
          </View>
        </SettingsSection>
        {blockMessage ? (
          <Text className="px-2 text-sm text-foreground-muted">{blockMessage}</Text>
        ) : null}
        {error ? (
          <Text selectable className="px-2 text-sm text-danger-foreground">
            {error}
          </Text>
        ) : null}
      </View>
      <Button
        tone="primary"
        fullWidth
        loading={saving}
        disabled={!canSave}
        onPress={() => void save()}
        label={gt`Save`}
      />
    </ScreenScrollView>
  );
}
