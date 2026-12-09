import { ORCHESTRATION_PROTOCOL_HEADER } from "@t3tools/contracts";
import { FWAI_DESKTOP_SCHEMES } from "@t3tools/shared/fwaiDesktopIdentity";

export const browserApiCorsAllowedMethods = ["GET", "POST", "OPTIONS"] as const;
export const browserApiCorsAllowedHeaders = [
  "authorization",
  "b3",
  "traceparent",
  "content-type",
  "content-encoding",
  "dpop",
  "if-none-match",
  "if-modified-since",
  ORCHESTRATION_PROTOCOL_HEADER,
] as const;
export const browserApiCorsExposedHeaders = ["etag"] as const;

export const DESKTOP_RENDERER_ORIGINS = [
  ...FWAI_DESKTOP_SCHEMES.map((scheme) => `${scheme}://app`),
  "fwai-dev://app",
];

/** MCP refuses every browser Origin with 403, so the browser CORS layer must not answer for it. */
export const MCP_HTTP_PATH = "/mcp";
