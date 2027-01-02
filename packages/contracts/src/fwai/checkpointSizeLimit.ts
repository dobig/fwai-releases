import * as Schema from "effect/Schema";

export class VcsCheckpointSizeLimitError extends Schema.TaggedError<VcsCheckpointSizeLimitError>()(
  "VcsCheckpointSizeLimitError",
  {
    operation: Schema.String,
    cwd: Schema.String,
    limit: Schema.Number,
    observed: Schema.Number,
  },
) {
  override get message(): string {
    return `Skipped checkpoint capture: it would add ${this.observed} bytes of new data, over the limit of ${this.limit} bytes. Add large build or cache directories to .gitignore or .git/info/exclude.`;
  }
}

/** The notice of a turn whose start or end was over the checkpoint size limit. Clients show it translated. */
export const CHECKPOINT_TOO_LARGE_NOTICE =
  "Checkpoint skipped: over 256 MB of new data in a project folder. Its changes in this turn can't be shown as a diff, and a rewind may not restore it. To save checkpoints again, add large build or cache folders to .gitignore.";
