// fwai: Settings > Providers lists each environment's provider instances, opens one to edit or
// remove it, and adds one (fwai_code#320).
import { useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import { providerInstanceEnabled } from "@t3tools/client-runtime/fwai-provider-instance-form";
import { providerClients } from "@t3tools/client-runtime/provider-clients";
import {
  isManagedDriverAllowed,
  isProviderDriverKind,
  type ServerProvider,
} from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { View } from "react-native";

import { ProviderIcon } from "../../components/ProviderIcon";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { SettingsSection } from "../../features/settings/components/SettingsSection";
import type { SettingsTarget } from "../../features/settings/settings-environment-filter";
import { environmentPresentations } from "../../state/presentation";
import { canAddProviderInstance, useCanManageProviderInstances } from "./ProviderInstanceSheet";

/** Hides the empty accounts card when an unrouted cloud environment starts with only Add provider. */
export function filterEnvironmentProviderAccountTargets(
  targets: readonly SettingsTarget[],
  permittedEnvironments: ReadonlySet<string>,
  providersByEnvironment: ReadonlyMap<string, ReadonlyArray<ServerProvider>>,
): readonly SettingsTarget[] {
  return targets.filter((environment) => {
    const policy = environment.serverConfig.managedPolicy;
    if (!permittedEnvironments.has(environment.environmentId) || !canAddProviderInstance(policy)) {
      return true;
    }
    return (providersByEnvironment.get(environment.environmentId) ?? []).some((provider) =>
      isManagedDriverAllowed(policy, provider.driver),
    );
  });
}

export function ProviderInstancesSections(props: { readonly targets: readonly SettingsTarget[] }) {
  return props.targets.map((target) => (
    <ProviderInstancesSection key={target.environmentId} environment={target} />
  ));
}

interface InstanceRow {
  readonly instanceId: string;
  readonly driver: string;
  readonly name: string;
  readonly enabled: boolean;
  readonly iconUrl: string | undefined;
}

function ProviderInstancesSection({ environment }: { readonly environment: SettingsTarget }) {
  const gt = useGT();
  const navigation = useNavigation();
  const { environmentId, serverConfig } = environment;
  const canManage = useCanManageProviderInstances(environmentId);
  const providers = useAtomValue(environmentPresentations.providersByEnvironmentAtom);
  if (!canManage) return null;
  const policy = serverConfig.managedPolicy;
  const instances = serverConfig.settings.providerInstances ?? {};
  // Providers fwai leaves unregistered have no client definition and stay out, as on web.
  const shown = (driver: string) =>
    isProviderDriverKind(driver) &&
    providerClients.get(driver) !== undefined &&
    isManagedDriverAllowed(policy, driver);
  const rows = new Map<string, InstanceRow>();
  for (const provider of providers.get(environmentId) ?? []) {
    if (!shown(provider.driver)) continue;
    rows.set(provider.instanceId, {
      instanceId: provider.instanceId,
      driver: provider.driver,
      name: provider.displayName ?? providerClients.get(provider.driver)!.label,
      // The environment's own setting, not one a project overrides.
      enabled: providerInstanceEnabled(instances[provider.instanceId], provider.driver),
      iconUrl: provider.iconUrl,
    });
  }
  for (const [instanceId, instance] of Object.entries(instances)) {
    if (rows.has(instanceId) || !shown(instance.driver)) continue;
    rows.set(instanceId, {
      instanceId,
      driver: instance.driver,
      name: instance.displayName ?? providerClients.get(instance.driver)!.label,
      enabled: providerInstanceEnabled(instance, instance.driver),
      iconUrl: undefined,
    });
  }
  const canAdd = canAddProviderInstance(policy);
  if (rows.size === 0 && !canAdd) return null;
  return (
    <SettingsSection title={gt`Provider instances on ${{ environment: environment.label }}`}>
      {[...rows.values()].map((row, index) => (
        <View
          key={row.instanceId}
          className={index > 0 ? "border-t border-border-subtle" : undefined}
        >
          <ListActionRow
            leading={<ProviderIcon provider={row.driver} iconUrl={row.iconUrl} size={20} />}
            label={row.name}
            description={row.instanceId}
            {...(row.enabled ? {} : { detail: gt`Turned off` })}
            onPress={() =>
              navigation.navigate("ProviderInstance", {
                environmentId,
                instanceId: row.instanceId,
              })
            }
          />
        </View>
      ))}
      {canAdd ? (
        <View className={rows.size > 0 ? "border-t border-border-subtle" : undefined}>
          <ListActionRow
            icon="plus"
            label={gt`Add provider`}
            onPress={() => navigation.navigate("ProviderInstance", { environmentId })}
          />
        </View>
      ) : null}
    </SettingsSection>
  );
}
