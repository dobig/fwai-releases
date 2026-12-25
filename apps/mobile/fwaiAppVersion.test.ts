import { expect, it } from "vite-plus/test";

import { fwaiAppVersion } from "./fwaiAppVersion.ts";
import desktopPackage from "../desktop/package.json" with { type: "json" };

it("uses the desktop release version unless T3CODE_MOBILE_VERSION overrides it", () => {
  expect(fwaiAppVersion({})).toBe(desktopPackage.version);
  expect(fwaiAppVersion({ T3CODE_MOBILE_VERSION: " 3.1.0 " })).toBe("3.1.0");
  expect(fwaiAppVersion({ T3CODE_MOBILE_VERSION: "" })).toBe(desktopPackage.version);
});

it("refuses a desktop package without a release version", () => {
  expect(() => fwaiAppVersion({}, () => "{}")).toThrow("no release version");
});
