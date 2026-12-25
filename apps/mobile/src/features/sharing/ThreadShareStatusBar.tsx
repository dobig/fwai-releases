import type { ScopedThreadRef } from "@t3tools/contracts";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { Button } from "../../components/ui/Button";
import { useQuietThreadShell } from "../../state/entities";
import { useCanShareThread } from "../../state/sharing";
import { openThreadShareSheet } from "./threadShareSheetState";

/**
 * For the owner of a thread they shared, or an agent proposed sharing: above the composer, and
 * opens the share sheet where shares are changed, revoked, approved or rejected.
 */
export function ThreadShareStatusBar(props: { readonly threadRef: ScopedThreadRef | null }) {
  const { threadRef } = props;
  const shell = useQuietThreadShell(threadRef);
  const canShare = useCanShareThread(threadRef?.environmentId ?? null);
  const shareCount = shell?.shareCount ?? 0;
  if (threadRef === null || shareCount === 0 || !canShare) return null;
  const proposed = (shell?.proposedShareCount ?? 0) > 0;
  return (
    <View className="flex-row items-center gap-2 px-4 pb-2">
      <SymbolView name="person.2" size={12} tintColorClassName="accent-foreground-muted" />
      <Text className="min-w-0 flex-1 text-xs text-foreground-muted" numberOfLines={1}>
        {proposed ? "Share proposed" : "Shared"}
      </Text>
      <Button
        label={proposed ? "Review" : "Manage"}
        accessibilityLabel="Manage sharing"
        tone="text"
        onPress={() => openThreadShareSheet(threadRef)}
      />
    </View>
  );
}
