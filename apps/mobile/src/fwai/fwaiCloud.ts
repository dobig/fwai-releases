import { resolveCloudPublicConfig } from "../features/cloud/publicConfig";

/** Without a cloud environment control plane (prod for now) there is no cloud, so no Inbox either. */
export function fwaiCloudConfigured(): boolean {
  return resolveCloudPublicConfig().fwai.cloudUrl !== null;
}
