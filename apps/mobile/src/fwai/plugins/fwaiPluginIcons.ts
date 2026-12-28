// fwai: a plugin manifest's icon id as the phone draws it: an SF Symbol on iOS, and on Android the
// name of a Material icon the native tab bar ships (t3-native-controls' drawable/t3_plugin_*).
import type { FwaiPluginIconId } from "@t3tools/contracts";
import type { SFSymbol } from "expo-symbols";

export const FWAI_PLUGIN_SF_SYMBOLS = {
  puzzle: "puzzlepiece.extension",
  grid: "square.grid.2x2",
  kanban: "rectangle.split.3x1",
  chart: "chart.bar",
  calendar: "calendar",
  terminal: "terminal",
  bolt: "bolt",
  // oxlint-disable-next-line t3code/no-sparkles-icon -- a plugin manifest's own "sparkles" icon id
  sparkles: "sparkles",
  checklist: "checklist",
  clock: "timer",
  database: "cylinder.split.1x2",
  globe: "globe",
  layers: "square.stack.3d.up",
  wrench: "wrench.and.screwdriver",
  bookmark: "bookmark",
  compass: "location.north.circle",
  inbox: "tray",
  folder: "folder",
  code: "chevron.left.forwardslash.chevron.right",
  flag: "flag",
} as const satisfies Readonly<Record<FwaiPluginIconId, SFSymbol>>;

export const fwaiPluginSymbol = (icon: FwaiPluginIconId | undefined) =>
  FWAI_PLUGIN_SF_SYMBOLS[icon ?? "puzzle"];

/** The native bar's icon name for a plugin; it falls back to the puzzle for one it lacks. */
export const fwaiPluginAndroidIcon = (icon: FwaiPluginIconId | undefined) =>
  `plugin_${icon ?? "puzzle"}`;
