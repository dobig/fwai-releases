import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { ProjectId, TrimmedNonEmptyString } from "../baseSchemas.ts";
import { UsageModelFilter } from "../usage.ts";
import {
  EMPTY_FWAI_CLIENT_PREFERENCES_PUSH,
  FwaiClientPreferencesPush,
} from "./clientPreferences.ts";

/** Spread into upstream's `ServerSettings`. */
export const FwaiServerSettingsFields = {
  /** Route Claude and new Codex threads through fwai Gateway with this environment's session. */
  fwaiGatewayEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** Which providers follow `fwaiGatewayEnabled`; each can stay on its own sign-in. */
  fwaiGatewayClaude: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  fwaiGatewayCodex: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  /** Organization project whose quota routed requests use by default; null uses the account's. */
  fwaiGatewayProjectId: Schema.NullOr(TrimmedNonEmptyString).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  /** "Allow cloud environments to run commands on this computer" (local execution). */
  fwaiLocalExecEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  /** Labs → Plugins: the plugin system for every client of this environment. Off, it acts as absent. */
  fwaiPluginsEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** Preferences pushed to this environment's clients; set through FwaiClientPreferences. */
  fwaiClientPreferences: FwaiClientPreferencesPush.pipe(
    Schema.withDecodingDefault(Effect.succeed(EMPTY_FWAI_CLIENT_PREFERENCES_PUSH)),
  ),
} as const;

/** Spread into upstream's `ServerSettingsPatch`. */
export const FwaiServerSettingsPatchFields = {
  fwaiGatewayEnabled: Schema.optionalKey(Schema.Boolean),
  fwaiGatewayClaude: Schema.optionalKey(Schema.Boolean),
  fwaiGatewayCodex: Schema.optionalKey(Schema.Boolean),
  fwaiGatewayProjectId: Schema.optionalKey(Schema.NullOr(TrimmedNonEmptyString)),
  fwaiLocalExecEnabled: Schema.optionalKey(Schema.Boolean),
  fwaiPluginsEnabled: Schema.optionalKey(Schema.Boolean),
  fwaiClientPreferences: Schema.optionalKey(FwaiClientPreferencesPush),
  /** Replaces the Usage tab's model filter whole; null clears it. */
  usageModelFilter: Schema.optional(Schema.NullOr(UsageModelFilter)),
  /**
   * For each project named here, its `projectSettingsOverrides` entry in the same patch is laid
   * over the saved overrides under the settings write lock instead of replacing them, and the
   * `reset` fields are removed so they inherit.
   */
  fwaiMergeProjectSettings: Schema.optionalKey(
    Schema.Record(ProjectId, Schema.Struct({ reset: Schema.Array(Schema.String) })),
  ),
} as const;
