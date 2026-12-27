import * as Schema from "effect/Schema";

import {
  type DevBuildRunState,
  devBuildRunState,
  type WorkflowRun,
} from "./fwai-dev-build-runs.ts";

// fwai Dev builds tag their commit ios-dev/<build> or android-dev/<versionCode> with "runtime <rv>".
// `publish --stage dev` publishes a platform only for the newest build's runtime; otherwise it
// skips it and starts one build (docs/fwai/release.md, "fwai Dev").

export const DevBuildPlatform = Schema.Literals(["ios", "android"]);
export type DevBuildPlatform = typeof DevBuildPlatform.Type;

const PLATFORMS: Record<
  DevBuildPlatform,
  { readonly tagPrefix: string; readonly workflow: string; readonly label: string }
> = {
  ios: { tagPrefix: "ios-dev", workflow: "ios.yml", label: "iOS" },
  android: { tagPrefix: "android-dev", workflow: "android.yml", label: "Android" },
};

export const devBuildTagPrefix = (platform: DevBuildPlatform) => PLATFORMS[platform].tagPrefix;
export const devBuildWorkflow = (platform: DevBuildPlatform) => PLATFORMS[platform].workflow;

/** The run name the iOS and Android workflows give a dev build started for a runtime. */
export const devBuildRunTitle = (platform: DevBuildPlatform, runtime: string) =>
  `${PLATFORMS[platform].label} dev runtime ${runtime}`;

/** `gh` arguments that start a dev build of the release repository's main for a runtime. */
export const devBuildDispatchArgs = (repo: string, platform: DevBuildPlatform, runtime: string) => [
  "workflow",
  "run",
  devBuildWorkflow(platform),
  "-R",
  repo,
  "--ref",
  "main",
  ...(platform === "ios" ? ["-f", "app=dev"] : []),
  "-f",
  `runtime=${runtime}`,
];

export const GitRefs = Schema.Array(
  Schema.Struct({
    ref: Schema.String,
    object: Schema.Struct({ sha: Schema.String, type: Schema.String }),
  }),
);
export type GitRef = (typeof GitRefs.Type)[number];

/** The newest dev build's tag: the highest build number, as the build scripts count them. */
export const newestDevBuildTag = (
  refs: ReadonlyArray<GitRef>,
  platform: DevBuildPlatform,
): GitRef | undefined => {
  const prefix = `refs/tags/${devBuildTagPrefix(platform)}/`;
  let newest: { readonly ref: GitRef; readonly number: bigint } | undefined;
  for (const ref of refs) {
    const number = ref.ref.startsWith(prefix) ? ref.ref.slice(prefix.length) : "";
    if (!/^\d{1,18}$/.test(number)) continue;
    if (!newest || BigInt(number) > newest.number) newest = { ref, number: BigInt(number) };
  }
  return newest?.ref;
};

/** The runtime an annotated build tag records on its first line, as fwai_ios_tag writes it. */
export const runtimeOfTagMessage = (message: string) =>
  /^runtime ([0-9A-Za-z.-]{1,64})$/.exec(message.split("\n", 1)[0]?.trim() ?? "")?.[1];

export type DevBuildDecision =
  /** The newest build runs this runtime: publish the update. */
  { readonly kind: "current" } | DevBuildRunState;

/**
 * What a dev publish does for one platform. A successful build whose tag is not the newest (the
 * runtime came back after a later build) starts a build again too.
 */
export const devBuildDecision = (input: {
  readonly platform: DevBuildPlatform;
  readonly runtime: string;
  readonly builtRuntime: string | undefined;
  readonly runs: ReadonlyArray<WorkflowRun>;
}): DevBuildDecision =>
  input.builtRuntime === input.runtime
    ? { kind: "current" }
    : devBuildRunState(input.runs, devBuildRunTitle(input.platform, input.runtime));

/** One line for the log and the run summary. */
export const devBuildReport = (input: {
  readonly platform: DevBuildPlatform;
  readonly runtime: string;
  readonly built: { readonly tag: string; readonly runtime: string | undefined } | undefined;
  readonly decision: DevBuildDecision;
  readonly workflowUrl: string;
}) => {
  const group = `dev/${input.platform}`;
  if (input.decision.kind === "current") {
    return `${group}: runtime ${input.runtime} is the one fwai Dev build ${input.built?.tag} runs`;
  }
  const why = input.built
    ? `differs from fwai Dev build ${input.built.tag} (${input.built.runtime ?? "no runtime recorded"})`
    : "has no fwai Dev build yet";
  const skipped = `${group}: runtime ${input.runtime} ${why}, so its update is skipped`;
  switch (input.decision.kind) {
    case "start":
      return `${skipped}; started a fwai Dev build for it, waiting for approval: ${input.workflowUrl}`;
    case "running":
      return `${skipped}; a fwai Dev build for it is already running or waiting for approval: ${input.decision.url}`;
    case "failed":
      return `${skipped}; the fwai Dev build for it failed, re-run it: ${input.decision.url}`;
  }
};
