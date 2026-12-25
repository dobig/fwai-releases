// oxlint-disable effecttsgo/node-builtin-import -- Expo evaluates the app config before any Effect runtime exists.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const desktopPackagePath = NodePath.join(
  NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
  "../desktop/package.json",
);

/**
 * The fwai release version, which every release writes to apps/desktop/package.json
 * (scripts/update-release-package-versions.ts). `T3CODE_MOBILE_VERSION` overrides it.
 */
export function fwaiAppVersion(
  env: Readonly<Record<string, string | undefined>>,
  readDesktopPackage = () => NodeFS.readFileSync(desktopPackagePath, "utf8"),
): string {
  const override = env.T3CODE_MOBILE_VERSION?.trim();
  if (override) return override;
  const version: unknown = JSON.parse(readDesktopPackage()).version;
  if (typeof version !== "string" || !/^\d+\.\d+\.\d+/.test(version)) {
    throw new Error(`fwai: apps/desktop/package.json has no release version (${String(version)})`);
  }
  return version;
}
