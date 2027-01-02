// fwai: Labs → Plugins on the phone, one switch per own connected environment, as the Labs page's
// machine betas do: the setting is the environment's, so every client connected to it follows.
// Off hides the plugins and keeps their data. A shared environment's switch is its owner's.
import { useAtomValue } from "@effect/atom-react";
import { AuthSettingsWriteScope, isManagedSettingPath } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { SettingsSection } from "../../features/settings/components/SettingsSection";
import { SettingsSwitchRow } from "../../features/settings/components/SettingsSwitchRow";
import { useEnvironments } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentsWithScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { ownEnvironmentIdsAtom } from "./pluginState";

export function FwaiPluginsLabsSection() {
  const gt = useGT();
  const own = useAtomValue(ownEnvironmentIdsAtom);
  const { environments } = useEnvironments();
  const connected = environments.filter(
    (environment) =>
      own?.has(environment.environmentId) === true &&
      environment.connection.phase === "connected" &&
      environment.serverConfig != null,
  );
  const writable = useEnvironmentsWithScope(connected, AuthSettingsWriteScope);
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: "fwaiPluginsEnabled update",
    reportFailure: true,
  });
  if (connected.length === 0) return null;
  return (
    <View className="gap-3">
      <SettingsSection title={gt`Plugins`}>
        {connected.map((environment) => {
          const policy = environment.serverConfig?.managedPolicy;
          const managed = isManagedSettingPath(policy, "fwaiPluginsEnabled");
          return (
            <SettingsSwitchRow
              key={environment.environmentId}
              icon="puzzlepiece.extension"
              label={environment.label}
              {...(managed
                ? { subtitle: gt`Managed by ${{ organization: policy?.organization }}.` }
                : {})}
              value={environment.serverConfig?.settings.fwaiPluginsEnabled === true}
              disabled={managed || !writable.has(environment.environmentId)}
              onValueChange={(value) =>
                void updateSettings({
                  environmentId: environment.environmentId,
                  input: { patch: { fwaiPluginsEnabled: value } },
                })
              }
            />
          );
        })}
      </SettingsSection>
      <Text className="px-2 text-sm text-foreground-muted">
        {gt`Small apps that open from the tab bar; turning this off hides them and keeps their data.`}
      </Text>
    </View>
  );
}
