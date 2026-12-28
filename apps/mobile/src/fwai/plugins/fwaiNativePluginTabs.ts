// fwai: whether this build's native tab bar can draw plugin tabs. Hot updates also reach builds made
// before the tab bars took plugin icons (docs/fwai/release.md, "Supported builds"); there a plugin
// tab would have no icon, so such builds show none.
type ViewConfigOf = (
  moduleName: string,
  viewName?: string,
) => { readonly validAttributes: Readonly<Record<string, unknown>> } | null;

/** The native view and prop each platform's tab bar takes plugin tabs through. */
const PLUGIN_TAB_PROP = {
  ios: { module: "T3NativeControls", view: "SidebarTabBar", prop: "tabMetadata" },
  android: { module: "T3WorkspaceNavigation", view: undefined, prop: "tabIcons" },
} as const;

/** Asks the native module itself (expo's view config lists every prop it registered). */
export function fwaiNativePluginTabsSupported(
  os: string,
  viewConfigOf: ViewConfigOf | undefined,
): boolean {
  const entry = os === "ios" || os === "android" ? PLUGIN_TAB_PROP[os] : undefined;
  // Not a native build of this app (tests, web): nothing to keep from an older one.
  if (!entry || !viewConfigOf) return true;
  return Object.hasOwn(viewConfigOf(entry.module, entry.view)?.validAttributes ?? {}, entry.prop);
}

/** expo's view config lookup, which every native build of this app installs before JS runs. */
export const expoViewConfigOf = (): ViewConfigOf | undefined => {
  const expo = (globalThis as { expo?: { getViewConfig?: ViewConfigOf } }).expo;
  return expo?.getViewConfig
    ? (moduleName, viewName) => expo.getViewConfig!(moduleName, viewName)
    : undefined;
};
