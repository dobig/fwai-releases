import { Platform } from "react-native";

/**
 * The free place left of the thread list header's own buttons: search on iOS, search and filter on
 * Android. The header is native on iOS and takes no drawing of ours, so the icon stands over it.
 */
export const agentFigureHeaderSpot = (windowWidth: number, safeTop: number) =>
  Platform.OS === "android"
    ? { x: windowWidth - 126, y: safeTop + 32 }
    : { x: windowWidth - 86, y: safeTop + 22 };
