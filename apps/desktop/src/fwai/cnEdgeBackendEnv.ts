import { cnEdgeEnabled } from "@t3tools/shared/fwaiCnEdge";

declare const __T3CODE_BUILD_FWAI_CN_EDGE__: string | undefined;

const builtOff = !cnEdgeEnabled(
  typeof __T3CODE_BUILD_FWAI_CN_EDGE__ === "undefined" ? undefined : __T3CODE_BUILD_FWAI_CN_EDGE__,
);

/**
 * A build with `T3CODE_FWAI_CN_EDGE=off` turns the China edge off in its renderer (a Vite define);
 * this hands the same switch to the embedded server and its cloudflared, which read it at runtime.
 * A value set in the desktop's own environment wins.
 */
export const cnEdgeBackendEnv = (
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string> =>
  builtOff && env.T3CODE_FWAI_CN_EDGE === undefined ? { T3CODE_FWAI_CN_EDGE: "off" } : {};
