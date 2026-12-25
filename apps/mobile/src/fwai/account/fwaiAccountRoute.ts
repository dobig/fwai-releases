import { Platform } from "react-native";

import { sheetRoute } from "../../features/layout/route-options";
import { rootNavigationRef } from "../../lib/rootNavigation";
import type { AppScreenOptions } from "../../native/glass-header-options";

/** fwai: the account page is the SettingsAuth route on every platform, not upstream's Clerk sheet. */
export function fwaiOpenAccountRoute(): boolean {
  rootNavigationRef.navigate("SettingsAuth");
  return true;
}

/**
 * Settings > fwai account. On iOS its SheetHeader puts the close button in the native bar, so
 * the route keeps that bar and opens as a sheet that also swipes closed. Android draws its own.
 */
export function fwaiAccountRouteOptions(): AppScreenOptions {
  return Platform.OS === "ios"
    ? sheetRoute({ header: "solid", detent: "full" })
    : { headerShown: false, presentation: "modal" };
}
