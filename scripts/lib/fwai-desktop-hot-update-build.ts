// oxlint-disable effecttsgo/node-builtin-import -- Build config reads the certificate before an Effect runtime exists.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

/**
 * fwai: the update signing root (the phone app's) baked into the desktop main process.
 * `T3CODE_FWAI_DESKTOP_HOT_UPDATES=off` builds without it, turning hot updates off;
 * `T3CODE_FWAI_DESKTOP_UPDATES_ROOT_FILE` builds with a throwaway root for testing.
 */
const DEFAULT_ROOT = NodePath.resolve(
  NodeURL.fileURLToPath(import.meta.url),
  "../../../apps/mobile/certs/fwai-updates-root.pem",
);

export function fwaiDesktopHotUpdateDefine(env: Readonly<Record<string, string | undefined>>) {
  const off = env.T3CODE_FWAI_DESKTOP_HOT_UPDATES?.trim().toLowerCase() === "off";
  const file = env.T3CODE_FWAI_DESKTOP_UPDATES_ROOT_FILE?.trim() || DEFAULT_ROOT;
  const pem = off || !NodeFS.existsSync(file) ? "" : NodeFS.readFileSync(file, "utf8");
  return { __T3CODE_BUILD_FWAI_DESKTOP_UPDATES_ROOT__: JSON.stringify(pem) };
}
