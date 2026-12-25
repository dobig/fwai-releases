import { HeaderHeightContext } from "@react-navigation/elements";
import { use } from "react";
import { Platform } from "react-native";

import { useBarInset } from "../../components/ui/useBarInset";
import { useNativeColumnLayoutMetrics } from "../../native/native-layout-metrics";

/**
 * Where a conversation's content starts: below the iOS header that floats over it. A pushed
 * screen's first frames have neither the stack's header height nor the column's metrics, so the
 * bar inset is a guess that changes some 250ms later; `measured` says it is the real one.
 */
export function useChatTopInset(): { readonly topInset: number; readonly measured: boolean } {
  const barInset = useBarInset();
  const headerHeight = use(HeaderHeightContext);
  const columnMetrics = useNativeColumnLayoutMetrics();
  if (Platform.OS !== "ios") return { topInset: 0, measured: true };
  return { topInset: barInset, measured: headerHeight !== undefined || columnMetrics != null };
}
