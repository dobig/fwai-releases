// fwai: a plain sign while older history of fwai Bot's window comes.
import { useGT } from "gt-react-native";
import { ActivityIndicator, View } from "react-native";

export function BotHistoryLoading() {
  const gt = useGT();
  return (
    <View accessible accessibilityLabel={gt`Loading earlier activity…`} className="mb-3 py-2">
      <ActivityIndicator size="small" />
    </View>
  );
}
