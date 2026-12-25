/**
 * On-disk contract between a packaged fwai desktop shell and a desktop runtime bundle: the web
 * client and local server it may load from `<stateDir>/desktop-runtime/<id>` instead of its own
 * package. A bundle loads only when its runtime fingerprint equals the shell's.
 */
import * as Schema from "effect/Schema";

export const FWAI_DESKTOP_RUNTIME_FORMAT = 1;
export const FWAI_DESKTOP_RUNTIME_DIR = "desktop-runtime";
export const FWAI_DESKTOP_RUNTIME_ACTIVE_FILE = "active.json";
export const FWAI_DESKTOP_RUNTIME_MANIFEST_FILE = "manifest.json";
/** Same layout as the package, so the server finds its client beside itself. */
export const FWAI_DESKTOP_RUNTIME_SERVER_ENTRY = "apps/server/dist/bin.mjs";
export const FWAI_DESKTOP_RUNTIME_CLIENT_DIR = "apps/server/dist/client";
/**
 * `1` in the app's environment turns bundle loading on. Off by default until bundles are signed:
 * until then anything running as the user could stage one.
 */
export const FWAI_DESKTOP_RUNTIME_ENABLE_ENV = "T3CODE_FWAI_RUNTIME_BUNDLES";

export const FwaiDesktopRuntimeId = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9][\w.-]{0,127}$/),
);

export const FwaiDesktopRuntimeFingerprint = Schema.String.check(
  Schema.isPattern(/^[a-f0-9]{64}$/),
);

/** `fwaiDesktopRuntime` in the packaged app's package.json. */
export const FwaiDesktopRuntimeShell = Schema.Struct({
  format: Schema.Literal(FWAI_DESKTOP_RUNTIME_FORMAT),
  fingerprint: FwaiDesktopRuntimeFingerprint,
  commit: Schema.String,
});
export type FwaiDesktopRuntimeShell = typeof FwaiDesktopRuntimeShell.Type;

export const FwaiDesktopRuntimeManifest = Schema.Struct({
  format: Schema.Literal(FWAI_DESKTOP_RUNTIME_FORMAT),
  fingerprint: FwaiDesktopRuntimeFingerprint,
  version: Schema.String,
  commit: Schema.String,
});
export type FwaiDesktopRuntimeManifest = typeof FwaiDesktopRuntimeManifest.Type;

export const FwaiDesktopRuntimeActive = Schema.Struct({ id: FwaiDesktopRuntimeId });
export type FwaiDesktopRuntimeActive = typeof FwaiDesktopRuntimeActive.Type;
