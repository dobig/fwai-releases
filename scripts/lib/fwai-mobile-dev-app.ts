// fwai Dev: the TestFlight app and APK that follow main (dev stack, `dev` channel).
// Kept outside apps/mobile: the runtime fingerprint hashes every module app.config.ts loads from
// there (fwaiUpdatesConfig.ts, fwaiAppVersion.ts), so editing one moves every app's runtime.

export const FWAI_DEV_APP_VARIANT = "dev";

// Starts with upstream's message, which apps/mobile/app.config.test.ts checks.
export const FWAI_APP_VARIANT_ERROR = `APP_VARIANT must be development, preview, or production. fwai also takes ${FWAI_DEV_APP_VARIANT} (fwai Dev).`;

const fromRepoRoot = (relativePath: string) => `../../${relativePath}`;

export const FWAI_DEV_APP = {
  appName: "fwai Dev",
  scheme: "fwai-devstage",
  iosBundleIdentifier: "com.fwaii.code.devstage",
  androidPackage: "com.fwaii.code.devstage",
  assets: {
    appIcon: fromRepoRoot("assets/devstage/devstage-ios-1024.png"),
    iosIcon: fromRepoRoot("assets/devstage/app-icon.icon"),
    androidAdaptiveForeground: "./assets/android-icon-foreground.png",
    androidAdaptiveBackgroundColor: "#F57A1F",
    androidAdaptiveBackgroundImage: "./assets/android-icon-background-devstage.png",
    androidMonochromeIcon: "./assets/android-icon-mark.png",
    androidNotificationIcon: "./assets/android-notification-icon.png",
    androidNotificationColor: "#C2380E",
  },
} as const;

type UpdatesVariant = "development" | "preview" | "production";

/**
 * The app's updates (apps/mobile/fwaiUpdatesConfig.ts, passed in so this module adds no
 * fingerprint source); fwai Dev takes preview's signed updates from the `dev` channel instead.
 */
export function fwaiAppUpdates<
  Env,
  Updates extends { readonly enabled?: boolean; readonly requestHeaders?: Record<string, string> },
>(
  variant: UpdatesVariant | typeof FWAI_DEV_APP_VARIANT,
  env: Env,
  updatesConfig: (variant: UpdatesVariant, env: Env) => Updates,
): Updates {
  if (variant !== FWAI_DEV_APP_VARIANT) return updatesConfig(variant, env);
  const previewUpdates = updatesConfig("preview", env);
  return previewUpdates.enabled
    ? { ...previewUpdates, requestHeaders: { "expo-channel-name": FWAI_DEV_APP_VARIANT } }
    : previewUpdates;
}

/**
 * The commit a dev or preview build was made from, for Settings > About on its built-in bundle.
 * Only the build sets it, together with EXPO_UPDATES_FINGERPRINT_OVERRIDE: the fingerprint hashes
 * the whole config, so its runtime is resolved without it (scripts/lib/fwai-mobile-build-commit.sh).
 */
export const FWAI_MOBILE_COMMIT_ENV = "T3CODE_FWAI_MOBILE_COMMIT";

export function fwaiMobileCommitExtra(env: Readonly<Record<string, string | undefined>>): {
  readonly commit?: string;
} {
  const commit = env[FWAI_MOBILE_COMMIT_ENV]?.trim();
  return commit && /^[0-9a-f]{7,40}$/.test(commit) ? { commit } : {};
}
