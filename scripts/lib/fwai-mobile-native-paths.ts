// What the installed mobile app's native code is built from, beyond its JavaScript. No imports, so
// `check:changed` (fwai-check-changed.ts) reads it without loading the OTA publisher.

/**
 * Files and directories of this repository, relative to its root: what app.config.ts and
 * fingerprint.config.js read, including the updates certificate an older build checks updates
 * against. The rest of the root native/ is desktop code. Of patches/, only those of the app's
 * native packages count (nativeInputsHash).
 */
export const NATIVE_INPUT_PATHS = [
  "apps/mobile/app.config.ts",
  "apps/mobile/fingerprint.config.js",
  "apps/mobile/fwaiAppVersion.ts",
  "apps/mobile/fwaiUpdatesConfig.ts",
  "apps/mobile/certs",
  "apps/mobile/package.json",
  "apps/mobile/plugins",
  "apps/mobile/modules",
  "apps/mobile/deps",
  "native/apple-speech",
  "patches",
] as const;

/** Paths whose change can change the hash: the files above, and the lockfile's dependencies. */
export const nativeInputsMayChange = (files: ReadonlyArray<string>) =>
  files.some(
    (file) =>
      file === "pnpm-lock.yaml" ||
      NATIVE_INPUT_PATHS.some((input) => file === input || file.startsWith(`${input}/`)),
  );
