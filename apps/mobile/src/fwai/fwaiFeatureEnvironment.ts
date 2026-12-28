// fwai: the environment an app build belongs to, for the phased feature table.
// It reads the Expo config's `appVariant`, which every build already carries, so the iOS runtime
// fingerprint does not change.
import type { FwaiStage } from "@t3tools/shared/fwaiDesktopIdentity";

/**
 * A dev client and the fwai Dev app are dev, the Preview app staging; a missing or unknown variant
 * counts as prod.
 */
export function mobileFeatureEnvironment(appVariant: unknown): FwaiStage {
  switch (appVariant) {
    case "development":
    case "dev":
      return "dev";
    case "preview":
      return "staging";
    default:
      return "prod";
  }
}
