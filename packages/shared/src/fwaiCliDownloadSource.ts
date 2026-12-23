import { type VendorCliInstallDriver, vendorCliInstallCommand } from "./vendorCliInstall.ts";

/**
 * Where fwai downloads Claude Code and Codex: the vendors' own servers, or the fwaii.com mirror
 * that llm_gateway keeps in sync (`deploy/site/sync-{claude-code,codex}-release.sh`).
 */
export type FwaiCliDownloadSourceKind = "official" | "mirror";

export interface FwaiCliDownloadSourceInfo {
  readonly source: FwaiCliDownloadSourceKind;
  readonly mirrorBase: string;
}

const FWAI_CLI_MIRROR_DEFAULT_BASE = "https://fwaii.com";
export const FWAI_NPM_MIRROR_REGISTRY = "https://registry.npmmirror.com";

export type FwaiMirroredCliDriver = "claudeAgent" | "codex";

export function isFwaiMirroredCliDriver(driver: string): driver is FwaiMirroredCliDriver {
  return driver === "claudeAgent" || driver === "codex";
}

// The base ends up inside `sh -c` / PowerShell commands, so only plain URL characters pass.
const SAFE_MIRROR_BASE = /^https?:\/\/[A-Za-z0-9.:[\]-]+(?:\/[A-Za-z0-9._~%/-]*)?$/u;

/** An http(s) URL without credentials, query or fragment, without its trailing slash; else null. */
export function parseFwaiCliMirrorBase(value: string): string | null {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.username || url.password || url.search || url.hash) return null;
  const base = url.href.replace(/\/+$/u, "");
  return SAFE_MIRROR_BASE.test(base) ? base : null;
}

/** The mirror base, or fwaii.com when `value` is unset or not a usable URL. */
export function normalizeFwaiCliMirrorBase(value: string | undefined): string {
  return (value?.trim() && parseFwaiCliMirrorBase(value)) || FWAI_CLI_MIRROR_DEFAULT_BASE;
}

/** The mirror carries macOS arm64/x64, Linux x64 and Windows x64 builds only. */
export function fwaiCliMirrorSupports(platform: NodeJS.Platform, arch: string): boolean {
  switch (platform) {
    case "darwin":
      return arch === "arm64" || arch === "x64";
    case "linux":
    case "win32":
      return arch === "x64";
    default:
      return false;
  }
}

const MIRROR_SCRIPT_PATHS: Record<FwaiMirroredCliDriver, string> = {
  claudeAgent: "fwai/cli/claude/install",
  codex: "fwai/cli/codex/install",
};

/** The mirror's install script, the same shape as the vendor command it replaces. */
export function fwaiMirrorCliInstallCommand(
  driver: FwaiMirroredCliDriver,
  platform: "darwin" | "linux" | "windows" | "unknown",
  mirrorBase: string,
): string {
  const script = `${normalizeFwaiCliMirrorBase(mirrorBase)}/${MIRROR_SCRIPT_PATHS[driver]}`;
  if (platform === "windows") {
    return driver === "codex"
      ? `$env:CODEX_NON_INTERACTIVE='1'; irm ${script}.ps1 | iex`
      : `irm ${script}.ps1 | iex`;
  }
  return driver === "codex"
    ? `curl -fsSL ${script}.sh | CODEX_NON_INTERACTIVE=1 sh`
    : `curl -fsSL ${script}.sh | bash`;
}

/** The install command for `driver` from the server's chosen source; official when unknown. */
export function fwaiVendorCliInstallCommand(
  driver: VendorCliInstallDriver,
  platform: "darwin" | "linux" | "windows" | "unknown",
  source: FwaiCliDownloadSourceInfo | null | undefined,
): string {
  return source?.source === "mirror" && isFwaiMirroredCliDriver(driver)
    ? fwaiMirrorCliInstallCommand(driver, platform, source.mirrorBase)
    : vendorCliInstallCommand(driver, platform);
}

export function fwaiMirrorLatestVersionUrl(driver: FwaiMirroredCliDriver, mirrorBase: string) {
  const name = driver === "claudeAgent" ? "claude-code" : "codex";
  return `${normalizeFwaiCliMirrorBase(mirrorBase)}/download/${name}/latest.json`;
}

export function fwaiNpmMirrorLatestUrl(packageName: string) {
  return `${FWAI_NPM_MIRROR_REGISTRY}/${packageName}/latest`;
}
