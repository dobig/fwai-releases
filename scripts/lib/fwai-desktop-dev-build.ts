// fwai: when dev's desktop runtime changes, a fwai Dev build (release.yml on fwai-releases' main)
// instead of a hot update no installed app could take. docs/fwai/release.md, "Dev".
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Hashes with node:crypto; Effect has no such service.
import * as NodeCrypto from "node:crypto";

import { canonicalJson } from "./fwai-desktop-runtime-fingerprint.ts";
import {
  type DevBuildRunState,
  devBuildRunState,
  type WorkflowRun,
} from "./fwai-dev-build-runs.ts";

/** The workflow and branch of fwai-releases that build fwai Dev. */
export const DEV_BUILD_WORKFLOW = "release.yml";
export const DEV_BUILD_REF = "main";

/**
 * A runtime without its version: every fwai Dev build has a version of its own, so the fingerprint
 * itself never repeats, while these parts say whether a build is needed.
 */
export const desktopRuntimeKey = (runtime: {
  readonly format: number;
  readonly parts: Readonly<Record<string, string>>;
}) =>
  NodeCrypto.createHash("sha256")
    .update(canonicalJson({ format: runtime.format, parts: runtime.parts }))
    .digest("hex")
    .slice(0, 16);

/** release.yml's run-name for a build started with `-f runtime=<key>`; a test holds the two in step. */
export const devBuildRunTitle = (key: string) => `fwai Dev build, runtime ${key}`;

export type DevBuildDecision = { readonly kind: "unchanged" } | DevBuildRunState;

/**
 * Whether to start a fwai Dev build for this checkout's runtime (`key`): never when the newest
 * build already has it, and not again while one for it runs or after one for it failed (a person
 * re-runs that).
 */
export const devBuildDecision = (input: {
  readonly key: string;
  readonly newestBuildKey: string | undefined;
  readonly runs: ReadonlyArray<WorkflowRun>;
}): DevBuildDecision =>
  input.newestBuildKey === input.key
    ? { kind: "unchanged" }
    : devBuildRunState(input.runs, devBuildRunTitle(input.key));
