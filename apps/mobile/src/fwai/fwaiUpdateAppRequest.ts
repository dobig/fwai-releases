// fwai: the request scripts/fwai-mobile-update.ts puts in a prod update for builds below minVersion.

export interface FwaiUpdateAppRequest {
  readonly minVersion: string;
  readonly url: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

/** The request in a manifest's extra.fwai.updateApp, when it is a well-formed one. */
export function fwaiUpdateAppRequest(manifest: unknown): FwaiUpdateAppRequest | null {
  const extra = isRecord(manifest) ? manifest.extra : undefined;
  const fwai = isRecord(extra) ? extra.fwai : undefined;
  const request = isRecord(fwai) ? fwai.updateApp : undefined;
  if (!isRecord(request)) return null;
  const { minVersion, url } = request;
  return typeof minVersion === "string" &&
    /^\d+\.\d+\.\d+$/.test(minVersion) &&
    typeof url === "string" &&
    url.startsWith("https://")
    ? { minVersion, url }
    : null;
}
