import * as Updates from "expo-updates";
import { useGT } from "gt-react-native";
import { View } from "react-native";

import { SymbolView } from "../components/ui/AppSymbol";
import { AppText as Text } from "../components/ui/AppText";
import { useFormattingLocale } from "../i18n/formattingLocale";
import { fwaiOtaUpdateTimeLabel } from "./fwaiOtaUpdateTime";

export function FwaiOtaUpdateRow() {
  const gt = useGT();
  const locale = useFormattingLocale();
  const updatedAt = fwaiOtaUpdateTimeLabel(Updates, { dev: __DEV__, locale });
  if (!updatedAt) return null;

  return (
    <View className="flex-row items-center gap-4 p-4">
      <SymbolView
        name="arrow.down.circle"
        size={22}
        tintColorClassName="accent-icon"
        type="monochrome"
        weight="regular"
      />
      <Text className="flex-1 text-lg text-foreground">
        {gt({ context: "when the app update now running was published" })`Updated`}
      </Text>
      <Text className="text-lg text-foreground-muted">{updatedAt}</Text>
    </View>
  );
}
