import { expect, it } from "vite-plus/test";

import { fwaiNativePluginTabsSupported } from "./fwaiNativePluginTabs";

it("shows plugin tabs only where the native tab bar registered their prop", () => {
  const nativeWith = (props: ReadonlyArray<string>) => (moduleName: string, viewName?: string) => ({
    validAttributes: Object.fromEntries(props.map((prop) => [prop, true])),
    moduleName,
    viewName,
  });
  // Builds before 1.0.36 register the tab bars without plugin icons.
  expect(fwaiNativePluginTabsSupported("ios", nativeWith(["tabs", "badges"]))).toBe(false);
  expect(fwaiNativePluginTabsSupported("ios", nativeWith(["tabs", "tabMetadata"]))).toBe(true);
  expect(fwaiNativePluginTabsSupported("android", nativeWith(["tabBadges"]))).toBe(false);
  expect(fwaiNativePluginTabsSupported("android", nativeWith(["tabIcons"]))).toBe(true);
  expect(fwaiNativePluginTabsSupported("ios", () => null)).toBe(false);
  expect(fwaiNativePluginTabsSupported("ios", undefined)).toBe(true);
  expect(fwaiNativePluginTabsSupported("web", nativeWith([]))).toBe(true);
});
