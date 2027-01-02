// fwai: the frame of the sheets about fwai Bot's jobs: the title on the left, a menu and Close on
// the right.
import { useGT } from "gt-react-native";
import type { ReactNode } from "react";
import { Platform, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppBar } from "../../components/ui/AppBar";
import type { AppBarMenu, AppBarMenuItem } from "../../components/ui/AppBar.types";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { SheetCloseButton } from "../../components/ui/SheetHeader";
import { Toast } from "../../components/ui/Toast";
import { SheetPane } from "../../components/ui/SheetPane";
import { tourSpot } from "../guides/tourSpots";
import { dismissUndo, useUndoNotice } from "./undoNotice";
import { noteAct } from "./userActed";

/** The system draws the menu, so no touch in the sheet tells of a choice there. */
const noted = (item: AppBarMenuItem): AppBarMenuItem =>
  "items" in item
    ? { ...item, items: item.items.map(noted) }
    : {
        ...item,
        onPress: () => {
          noteAct();
          item.onPress();
        },
      };

export function JobsSheetFrame(props: {
  readonly title: string;
  readonly subtitle: string | undefined;
  readonly menu: AppBarMenu | null;
  readonly spot: "workbench" | "details";
  readonly onClose: () => void;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const undone = useUndoNotice();
  const bar = {
    title: props.title,
    subtitle: props.subtitle,
    menus:
      props.menu === null
        ? []
        : [
            {
              ...props.menu,
              separateBackground: false,
              items: props.menu.items.map(noted),
            },
          ],
  };
  return (
    <SheetPane surface="screen">
      <View
        ref={tourSpot(props.spot)}
        collapsable={false}
        pointerEvents="none"
        className="absolute inset-0"
      />
      {Platform.OS === "ios" ? (
        // UIKit lays the items out from the trailing edge, actions before menus.
        <AppBar
          {...bar}
          actions={[
            {
              accessibilityLabel: gt`Close`,
              icon: "xmark",
              separateBackground: false,
              onPress: props.onClose,
            },
          ]}
        />
      ) : (
        <AppBar
          {...bar}
          embedded
          trailing={<SheetCloseButton onClose={props.onClose} />}
          hideBottomBorder
        />
      )}
      <ScreenContent insetHorizontal>
        <View className="flex-1" onTouchStart={noteAct}>
          {props.children}
          {undone === null ? null : (
            <View
              pointerEvents="box-none"
              className="absolute inset-x-6 z-50"
              style={{ bottom: insets.bottom + 12 }}
            >
              <Toast
                message={undone.message}
                action={{ label: gt`Undo`, onPress: undone.undo }}
                dismissMode="swipe"
                onDismiss={dismissUndo}
              />
            </View>
          )}
        </View>
      </ScreenContent>
    </SheetPane>
  );
}
