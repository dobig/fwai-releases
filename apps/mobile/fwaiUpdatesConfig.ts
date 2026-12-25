// oxlint-disable effecttsgo/node-builtin-import -- Expo evaluates the app config before any Effect runtime exists.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import type { ExpoConfig } from "expo/config";

// Never fwai.space: a URL built into a binary stays until that binary is gone.
export const FWAI_UPDATES_URL = "https://ota.fwaii.com/manifest";
// Root CA only. The signing certificate comes with each response (fwaiWithUpdatesCertificateChain),
// so it can be replaced without a store release; replacing the root needs one.
export const FWAI_UPDATES_ROOT_CERTIFICATE = "./certs/fwai-updates-root.pem";

const rootCertificatePath = NodePath.join(
  NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
  FWAI_UPDATES_ROOT_CERTIFICATE,
);

type Updates = NonNullable<ExpoConfig["updates"]>;

/**
 * Signed updates from ota.fwaii.com for preview (staging, channel `preview`) and production
 * builds. `T3CODE_FWAI_MOBILE_UPDATES=off` builds without them.
 */
export function fwaiUpdatesConfig(
  variant: "development" | "preview" | "production",
  env: Readonly<Record<string, string | undefined>>,
  hasRootCertificate = NodeFS.existsSync(rootCertificatePath),
): Updates {
  const off = { enabled: false, checkAutomatically: "ON_LOAD", fallbackToCacheTimeout: 0 } as const;
  if (variant === "development" || env.T3CODE_FWAI_MOBILE_UPDATES?.trim().toLowerCase() === "off")
    return off;
  if (!hasRootCertificate) {
    console.warn(
      `fwai: no ${FWAI_UPDATES_ROOT_CERTIFICATE}; this build has updates off (docs/fwai/release.md, init-root).`,
    );
    return off;
  }
  return {
    ...off,
    enabled: true,
    url: FWAI_UPDATES_URL,
    requestHeaders: { "expo-channel-name": variant },
    codeSigningCertificate: FWAI_UPDATES_ROOT_CERTIFICATE,
    codeSigningMetadata: { keyid: "main", alg: "rsa-v1_5-sha256" },
  };
}
