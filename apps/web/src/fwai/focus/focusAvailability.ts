// fwai: Focus is an experiment for local dev and staging builds only (dobig/fwai_code#683).
import { parseFwaiStage } from "@t3tools/shared/fwaiDesktopIdentity";

/** Whether this build offers Focus at all; prod, an empty stage and a stage it cannot read never do. */
export function isFocusBuild(build: { readonly dev: boolean; readonly stage: string | undefined }) {
  if (build.dev) return true;
  try {
    return parseFwaiStage(build.stage) === "staging";
  } catch {
    return false;
  }
}
