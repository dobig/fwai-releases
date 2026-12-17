import { normalizeFwaiGatewayUrl } from "@t3tools/shared/fwaiGateway";

/** The cloud environment control plane's origin, or null in stages without one (prod for now). */
export function fwaiCloudUrl(): string | null {
  return normalizeFwaiGatewayUrl(import.meta.env.VITE_T3CODE_FWAI_CLOUD_URL as string | undefined);
}

/** Without a control plane there are no cloud environments: cloud sync and its notices hide too. */
export function fwaiCloudConfigured(): boolean {
  return fwaiCloudUrl() !== null;
}
