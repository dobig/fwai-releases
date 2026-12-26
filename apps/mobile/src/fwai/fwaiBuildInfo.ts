export interface FwaiBuildSource {
  readonly appVariant: unknown;
  readonly isEmbeddedLaunch: boolean;
  /** expo-updates' manifest of the running update. */
  readonly manifest: unknown;
  /** The built-in config's extra (Constants.expoConfig.extra). */
  readonly embeddedExtra: unknown;
}

export interface FwaiBuildInfo {
  readonly environment: "dev" | "staging";
  readonly commit: string | null;
}

const ENVIRONMENTS: Record<string, FwaiBuildInfo["environment"]> = {
  dev: "dev",
  preview: "staging",
};

const commitIn = (extra: unknown) => {
  const fwai = typeof extra === "object" && extra !== null && "fwai" in extra ? extra.fwai : null;
  const commit =
    typeof fwai === "object" && fwai !== null && "commit" in fwai ? fwai.commit : undefined;
  return typeof commit === "string" && /^[0-9a-f]{7,40}$/.test(commit) ? commit : null;
};

/**
 * What fwai Dev and fwai Preview show in About: their environment, and the commit the running
 * code was published from. An update carries it in its manifest (never in its config, or every
 * commit would publish); the built-in bundle in its config, set by the build.
 */
export function fwaiBuildInfo(source: FwaiBuildSource): FwaiBuildInfo | null {
  const environment =
    typeof source.appVariant === "string" ? ENVIRONMENTS[source.appVariant] : undefined;
  if (!environment) return null;
  const manifest = source.manifest;
  const commit = source.isEmbeddedLaunch
    ? commitIn(source.embeddedExtra)
    : commitIn(
        typeof manifest === "object" && manifest !== null && "extra" in manifest
          ? manifest.extra
          : null,
      );
  return { environment, commit: commit?.slice(0, 10) ?? null };
}
