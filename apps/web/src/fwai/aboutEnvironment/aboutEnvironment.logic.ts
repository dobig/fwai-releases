// fwai: Settings → About names the environment and commit of dev and staging builds.
import { parseFwaiStage } from "@t3tools/shared/fwaiDesktopIdentity";

export interface FwaiAboutEnvironment {
  /** The stage's name, as the app's title shows it. */
  readonly label: "Dev" | "Staging";
  /** The commit the running web client and server were published from; null when unknown. */
  readonly commit: string | null;
}

/**
 * Prod, and a stage the build cannot read, show nothing. The commit comes from the hot update the
 * desktop runs, or the package's own record for the built-in version, never from the bundle, so
 * a new commit alone does not change what a hot update ships.
 */
export function fwaiAboutEnvironment(
  stage: string | undefined,
  runningCommit: string | null,
): FwaiAboutEnvironment | null {
  let parsed;
  try {
    parsed = parseFwaiStage(stage);
  } catch {
    return null;
  }
  if (parsed === "prod") return null;
  const commit = runningCommit?.trim() ? runningCommit.trim().slice(0, 7) : null;
  // oxlint-disable-next-line t3code/no-untranslated-copy -- stage name, part of the product name
  return { label: parsed === "dev" ? "Dev" : "Staging", commit };
}
