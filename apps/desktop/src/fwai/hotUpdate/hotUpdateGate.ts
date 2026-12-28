import type { FwaiStage } from "@t3tools/shared/fwaiDesktopIdentity";
import type { FwaiDesktopUpdateChannel } from "@t3tools/shared/fwaiDesktopUpdate";

import { DESKTOP_IDENTITY } from "../../app/DesktopStage.ts";
import type { UpdatePolicy } from "../../updates/DesktopUpdatePolicy.ts";

/**
 * The update signing root (apps/mobile/certs/fwai-updates-root.pem), baked in by
 * apps/desktop/vite.config.ts; empty when built with `T3CODE_FWAI_DESKTOP_HOT_UPDATES=off` or
 * without the certificate.
 */
declare const __T3CODE_BUILD_FWAI_DESKTOP_UPDATES_ROOT__: string | undefined;

export const BUILT_IN_UPDATES_ROOT =
  typeof __T3CODE_BUILD_FWAI_DESKTOP_UPDATES_ROOT__ === "undefined" ||
  __T3CODE_BUILD_FWAI_DESKTOP_UPDATES_ROOT__.trim() === ""
    ? undefined
    : __T3CODE_BUILD_FWAI_DESKTOP_UPDATES_ROOT__;

const STAGE_CHANNELS: Readonly<Record<FwaiStage, FwaiDesktopUpdateChannel>> = {
  prod: "production",
  staging: "preview",
  dev: "dev",
};

/** Each stage's app follows its own channel; a stage without one throws rather than take prod's. */
export function hotUpdateChannelForStage(stage: FwaiStage): FwaiDesktopUpdateChannel {
  const channel = STAGE_CHANNELS[stage];
  if (channel === undefined) throw new Error(`No hot update channel for stage "${stage}".`);
  return channel;
}

export const HOT_UPDATE_CHANNEL = hotUpdateChannelForStage(DESKTOP_IDENTITY.stage);

/**
 * Another update site, for testing against a local one. Anything it serves still has to be signed
 * under the built-in root.
 */
export const HOT_UPDATE_ORIGIN_ENV = "T3CODE_FWAI_DESKTOP_UPDATE_ORIGIN";

export interface HotUpdateGate {
  readonly isPackaged: boolean;
  readonly isDevelopment: boolean;
  readonly rootPem: string | undefined;
  readonly policy: Pick<UpdatePolicy, "mode" | "feedUrl">;
  readonly disableAutoUpdate: boolean;
}

/** Why hot updates are off on this launch, or undefined when they are on. */
export function hotUpdateOffReason(gate: HotUpdateGate): string | undefined {
  if (gate.isDevelopment || !gate.isPackaged) return "development build";
  if (gate.rootPem === undefined) return "built without hot updates";
  if (gate.policy.mode === "off") return "updates are off by policy";
  // A mirror serves full releases only; its users must not take updates from elsewhere.
  if (gate.policy.feedUrl !== undefined) return "the policy sets an update mirror";
  if (gate.disableAutoUpdate) return "T3CODE_DISABLE_AUTO_UPDATE is set";
  return undefined;
}
