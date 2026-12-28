import Constants from "expo-constants";
import * as Updates from "expo-updates";
import { useGT } from "gt-react-native";
import { View } from "react-native";

import { SymbolView, type AppSymbolName } from "../components/ui/AppSymbol";
import { AppText as Text } from "../components/ui/AppText";
import { SettingsRow } from "../features/settings/components/SettingsRow";
import { useFormattingLocale } from "../i18n/formattingLocale";
import { fwaiBuildInfo } from "./fwaiBuildInfo";
import { fwaiOtaUpdateTimeLabel } from "./fwaiOtaUpdateTime";
import { currentFwaiUpdateAppRequest, openFwaiUpdateApp } from "./fwaiUpdateApp";

/**
 * About's fwai rows: environment and commit (fwai Dev, fwai Preview), the update time, and the way
 * to a newer build when this one is below the supported minimum.
 */
export function FwaiOtaUpdateRow() {
  const gt = useGT();
  const updateApp = currentFwaiUpdateAppRequest();
  const locale = useFormattingLocale();
  const updatedAt = fwaiOtaUpdateTimeLabel(Updates, { dev: __DEV__, locale });
  const build = fwaiBuildInfo({
    appVariant: Constants.expoConfig?.extra?.appVariant,
    isEmbeddedLaunch: Updates.isEmbeddedLaunch,
    manifest: Updates.manifest,
    embeddedExtra: Constants.expoConfig?.extra,
  });

  return (
    <>
      {build ? (
        <AboutRow
          icon="server.rack"
          label={gt({ context: "the server stack this app build connects to" })`Environment`}
          value={build.environment}
        />
      ) : null}
      {build?.commit ? (
        <AboutRow
          icon="git.commit"
          label={gt({ context: "the source commit of the app code now running" })`Commit`}
          value={build.commit}
          selectable
        />
      ) : null}
      {updatedAt ? (
        <AboutRow
          icon="arrow.down.circle"
          label={gt({ context: "when the app update now running was published" })`Updated`}
          value={updatedAt}
        />
      ) : null}
      {updateApp ? (
        <SettingsRow
          icon="arrow.up.circle"
          label={gt({
            context: "opens the store to install a newer version of this app",
          })`Update app`}
          onPress={() => openFwaiUpdateApp(updateApp)}
        />
      ) : null}
    </>
  );
}

function AboutRow(props: {
  readonly icon: AppSymbolName;
  readonly label: string;
  readonly value: string;
  readonly selectable?: boolean;
}) {
  return (
    <View className="flex-row items-center gap-4 p-4">
      <SymbolView
        name={props.icon}
        size={22}
        tintColorClassName="accent-icon"
        type="monochrome"
        weight="regular"
      />
      <Text className="flex-1 text-lg text-foreground">{props.label}</Text>
      <Text className="text-lg text-foreground-muted" selectable={props.selectable}>
        {props.value}
      </Text>
    </View>
  );
}
