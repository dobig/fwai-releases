import type { DesktopAppBranding } from "@t3tools/contracts";
import { BRAND } from "@t3tools/shared/brand"; // fwai:
import { formatAppDisplayName, resolveHostedAppChannelLabel } from "./branding.logic";

function readInjectedDesktopAppBranding(): DesktopAppBranding | null {
  if (typeof window === "undefined") {
    return null;
  }

  return window.desktopBridge?.getAppBranding() ?? null;
}

const injectedDesktopAppBranding = readInjectedDesktopAppBranding();
const hostedAppChannel = import.meta.env.VITE_HOSTED_APP_CHANNEL?.trim().toLowerCase();

export const HOSTED_APP_CHANNEL =
  hostedAppChannel === "latest" || hostedAppChannel === "nightly" ? hostedAppChannel : null;
export const HOSTED_APP_CHANNEL_LABEL = resolveHostedAppChannelLabel(HOSTED_APP_CHANNEL);
export const APP_BASE_NAME = injectedDesktopAppBranding?.baseName ?? BRAND.productName;
/** Null for the released app, which is plain `fwai`. */
export const APP_STAGE_LABEL: string | null = injectedDesktopAppBranding
  ? injectedDesktopAppBranding.stageLabel
  : (HOSTED_APP_CHANNEL_LABEL ?? (import.meta.env.DEV ? "Dev" : null));
export const APP_DISPLAY_NAME =
  injectedDesktopAppBranding?.displayName ??
  formatAppDisplayName({ baseName: APP_BASE_NAME, stageLabel: APP_STAGE_LABEL });
export const APP_VERSION = import.meta.env.APP_VERSION || "0.0.0";
export const DESKTOP_DOWNLOAD_URL = `https://github.com/${BRAND.releaseRepository}/releases`;
/** fwai's mobile app is not in the stores yet; a null store is left out of Settings. */
export const MOBILE_APP_STORE_URLS: {
  readonly appStore: string | null;
  readonly googlePlay: string | null;
} = { appStore: null, googlePlay: null };
export const HAS_MOBILE_APP_STORE_LINKS =
  MOBILE_APP_STORE_URLS.appStore !== null || MOBILE_APP_STORE_URLS.googlePlay !== null;
/** One link for both stores; null while fwai has none, which hides the Welcome page's phone row. */
export const MOBILE_APP_URL: string | null = null;
