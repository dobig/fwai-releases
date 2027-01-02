import * as Schema from "effect/Schema";

/** What only a fwai server says it can do; spread into upstream's `ExecutionEnvironmentCapabilities`. */
export const FwaiEnvironmentCapabilityFields = {
  /** Keeps fwai Bot's work as jobs and serves them (`fwai.jobs.*`). */
  botJobs: Schema.optionalKey(Schema.Boolean),
  /** Says what a task at any depth waits on the user for (`fwai.jobs.asks`). */
  botJobAsks: Schema.optionalKey(Schema.Boolean),
} as const;
