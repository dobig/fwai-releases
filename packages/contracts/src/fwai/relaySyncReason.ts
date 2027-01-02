import * as Schema from "effect/Schema";

// fwai: why a message-sync request went out. Only dev builds send it, and only the dev relay's
// request log reads it: the relay never acts on it, and logs a value it does not know as `unknown`.

/** Why a client (phone, web, desktop window) syncs; `more`: the last answer left work to read. */
export const RELAY_CLIENT_SYNC_REASONS = [
  "start",
  "foreground",
  "network",
  "fallback",
  "push-connected",
  "follow",
  "hint",
  "push",
  "more",
  "send",
  "retry",
] as const;
export type RelayClientSyncReason = (typeof RELAY_CLIENT_SYNC_REASONS)[number];

/** Why a computer's server syncs. */
export const RELAY_ENVIRONMENT_SYNC_REASONS = [
  "start",
  "wake",
  "reconnect",
  "catch-up",
  "more",
  "send",
  "retry",
] as const;
export type RelayEnvironmentSyncReason = (typeof RELAY_ENVIRONMENT_SYNC_REASONS)[number];

/** Plain strings on the wire: a value this relay does not know never fails the request. */
export const RelaySyncReasonField = Schema.optionalKey(Schema.Array(Schema.String));

/** The request as a build on `environment` sends it: its reasons, deduplicated, on dev only. */
export const withRelaySyncReason = <R extends object>(
  environment: string,
  request: R,
  reasons: Iterable<string>,
): R & { readonly reason?: ReadonlyArray<string> } => {
  const reason = [...new Set(reasons)];
  return environment === "dev" && reason.length > 0 ? { ...request, reason } : request;
};
