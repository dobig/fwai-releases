import * as Schema from "effect/Schema";

// The fwai Dev builds (desktop, iOS, Android) each run a fwai-releases workflow named for the
// runtime it builds; this decides from those runs whether to start one.

/** `gh api repos/<repo>/actions/workflows/<workflow>/runs`, newest first. */
export const WorkflowRuns = Schema.Struct({
  workflow_runs: Schema.Array(
    Schema.Struct({
      display_title: Schema.String,
      status: Schema.NullOr(Schema.String),
      conclusion: Schema.NullOr(Schema.String),
      html_url: Schema.String,
    }),
  ),
});
export type WorkflowRun = (typeof WorkflowRuns.Type)["workflow_runs"][number];

const FAILED = new Set(["failure", "timed_out", "startup_failure", "action_required", "stale"]);

export type DevBuildRunState =
  /** Nothing builds this runtime yet: start one build. */
  | { readonly kind: "start" }
  /** A build of this runtime is running or waiting for approval. */
  | { readonly kind: "running"; readonly url: string }
  /** A build of this runtime failed; a maintainer re-runs it. */
  | { readonly kind: "failed"; readonly url: string };

/**
 * The runs named `title` (one runtime's builds). Runs of other runtimes do not count, and neither
 * does a cancelled one (a newer build replaced it) or a successful one.
 */
export const devBuildRunState = (
  runs: ReadonlyArray<WorkflowRun>,
  title: string,
): DevBuildRunState => {
  const named = runs.filter((run) => run.display_title === title);
  const running = named.find((run) => run.status !== "completed");
  if (running) return { kind: "running", url: running.html_url };
  const failed = named.find((run) => FAILED.has(run.conclusion ?? ""));
  if (failed) return { kind: "failed", url: failed.html_url };
  return { kind: "start" };
};
