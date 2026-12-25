import type { ReactNode } from "react";
import { Platform, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { ScreenContent } from "../../components/ui/ScreenContent";
import { SheetHeader } from "../../components/ui/SheetHeader";
import type { SheetHeaderProps } from "../../components/ui/SheetHeader.types";
import { useAdaptiveWorkspaceLayout } from "../../features/layout/AdaptiveWorkspaceLayout";

/**
 * A chat sheet: its header, then grouped rounded sections that scroll, and a footer (the sheet's
 * actions) that stays in view at any detent.
 */
export function ChatSheet(
  props: SheetHeaderProps & { readonly children: ReactNode; readonly footer?: ReactNode },
) {
  const { children, footer, ...header } = props;
  const { layout } = useAdaptiveWorkspaceLayout();
  const insets = useSafeAreaInsets();
  return (
    <View collapsable={false} className="flex-1 bg-sheet">
      <SheetHeader {...header} />
      <ScreenContent insetHorizontal={layout.usesSplitView}>
        <ScrollView
          className="flex-1"
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode={Platform.OS === "ios" ? "interactive" : "on-drag"}
          automaticallyAdjustKeyboardInsets={Platform.OS === "ios"}
          contentInsetAdjustmentBehavior={Platform.OS === "ios" ? "automatic" : "never"}
          contentContainerClassName="gap-6 px-4 pt-2"
          contentContainerStyle={{
            paddingBottom: footer === undefined ? Math.max(insets.bottom, 16) + 8 : 16,
          }}
        >
          {children}
        </ScrollView>
        {footer !== undefined ? (
          <View
            className="border-t border-border px-4 pt-3"
            style={{ paddingBottom: Math.max(insets.bottom, 16) }}
          >
            {footer}
          </View>
        ) : null}
      </ScreenContent>
    </View>
  );
}
