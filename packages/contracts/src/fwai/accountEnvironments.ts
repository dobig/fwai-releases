import * as Schema from "effect/Schema";

import { EnvironmentId } from "../baseSchemas.ts";
import { RelayManagedTunnelUsage } from "./relayTunnels.ts";

// The environments on the owner's fwai Connect account, as the client's own Account page lists
// them, and the `fwai_account_environments` MCP tool that reads and changes them through it.

/**
 * How an environment is linked: `managed_tunnel` reaches it through a fwai Connect tunnel (counts
 * against the account's cap); `publish_only` only publishes agent activity.
 */
export const FwaiAccountEnvironmentLinkKind = Schema.Literals(["managed_tunnel", "publish_only"]);
export type FwaiAccountEnvironmentLinkKind = typeof FwaiAccountEnvironmentLinkKind.Type;

/** What `link` asks for; `managed` is a tunnel, as Settings' Connect switch makes one. */
export const FwaiAccountEnvironmentLinkMode = Schema.Literals(["managed", "publish_only"]);
export type FwaiAccountEnvironmentLinkMode = typeof FwaiAccountEnvironmentLinkMode.Type;

export const FwaiAccountEnvironment = Schema.Struct({
  environmentId: EnvironmentId,
  name: Schema.String,
  /** Null while the relay could not tell (its status check failed). */
  online: Schema.NullOr(Schema.Boolean),
  /** The environment this call came from. */
  current: Schema.Boolean,
  link: FwaiAccountEnvironmentLinkKind,
  linkedAt: Schema.String,
});
export type FwaiAccountEnvironment = typeof FwaiAccountEnvironment.Type;

export const FwaiAccountEnvironmentsReport = Schema.Struct({
  environments: Schema.Array(FwaiAccountEnvironment),
  /** The environment this call came from, listed or not. */
  currentEnvironmentId: EnvironmentId,
  /** Managed tunnels on the account and its cap; null when the relay did not answer. */
  tunnels: Schema.NullOr(RelayManagedTunnelUsage),
});
export type FwaiAccountEnvironmentsReport = typeof FwaiAccountEnvironmentsReport.Type;

export const FwaiAccountEnvironmentsOperation = Schema.Literals(["list", "link", "unlink"]);
export type FwaiAccountEnvironmentsOperation = typeof FwaiAccountEnvironmentsOperation.Type;

export const FwaiAccountEnvironmentsToolInput = Schema.Struct({
  action: FwaiAccountEnvironmentsOperation,
  environmentId: Schema.optional(EnvironmentId).annotate({
    description:
      "`link` / `unlink`: the environment to change; this one when absent. `link` needs one the user's app is connected to.",
  }),
  mode: Schema.optional(FwaiAccountEnvironmentLinkMode).annotate({
    description:
      "`link` only: `managed` (a fwai Connect tunnel, counts against the cap) or `publish_only` (agent activity only). Absent: what the app's own Settings links with.",
  }),
});
export type FwaiAccountEnvironmentsToolInput = typeof FwaiAccountEnvironmentsToolInput.Type;

export const FwaiAccountEnvironmentsToolResult = Schema.Struct({
  ...FwaiAccountEnvironmentsReport.fields,
  /** `link` / `unlink`: false when it was already so. */
  changed: Schema.optional(Schema.Boolean),
  /** False when the app answered before finishing, because the change cuts the relay route its answer travels on. */
  settled: Schema.optional(Schema.Boolean),
});
export type FwaiAccountEnvironmentsToolResult = typeof FwaiAccountEnvironmentsToolResult.Type;
