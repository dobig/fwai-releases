import * as Schema from "effect/Schema";

import { ProjectId } from "../baseSchemas.ts";
import { KeybindingValue, KeybindingWhen } from "../keybindings.ts";
import { ServerConfigIssue } from "../server.ts";

/**
 * Agent tools that read and change this environment's server settings and keyboard shortcuts.
 * Settings travel as "field name → value" maps, so a call carries only what it changes;
 * `fwai_settings_read` lists the writable fields with their JSON Schemas.
 */

const SettingsValues = Schema.Record(Schema.String, Schema.Unknown);

export const FwaiSettingsReadInput = Schema.Struct({
  projectId: Schema.optionalKey(
    ProjectId.annotate({
      description: "Read this project's effective values and the overrides it stores.",
    }),
  ),
});
export type FwaiSettingsReadInput = typeof FwaiSettingsReadInput.Type;

export const FwaiSettingsReadResult = Schema.Struct({
  scope: Schema.Literals(["environment", "project"]),
  /** Each writable field's current value; with `projectId`, the value that project uses. */
  settings: SettingsValues,
  /** With `projectId`: the overrides it stores, as written; other fields inherit. */
  overrides: Schema.optionalKey(SettingsValues),
  /** JSON Schema of each writable field, with `$defs` for the types they share. */
  fields: SettingsValues,
});
export type FwaiSettingsReadResult = typeof FwaiSettingsReadResult.Type;

export const FwaiSettingsUpdateInput = Schema.Struct({
  projectId: Schema.optionalKey(
    ProjectId.annotate({
      description:
        "Change this project's overrides instead of the whole environment. Each value replaces the project's value for that field.",
    }),
  ),
  settings: Schema.optionalKey(
    Schema.Record(Schema.String, Schema.Json).annotate({
      description:
        "Field name → new value, as `fwai_settings_read`'s `fields` describe them. Omitted fields stay as they are.",
    }),
  ),
  reset: Schema.optionalKey(
    Schema.Array(Schema.String).annotate({
      description: "With `projectId`: fields whose override is removed, so they inherit again.",
    }),
  ),
});
export type FwaiSettingsUpdateInput = typeof FwaiSettingsUpdateInput.Type;

export const FwaiSettingsUpdateResult = Schema.Struct({
  scope: Schema.Literals(["environment", "project"]),
  /** The changed fields' values after the save, as a read shows them. */
  settings: SettingsValues,
  overrides: Schema.optionalKey(SettingsValues),
});
export type FwaiSettingsUpdateResult = typeof FwaiSettingsUpdateResult.Type;

export const FwaiKeybinding = Schema.Struct({
  command: Schema.String,
  key: Schema.String,
  when: Schema.optionalKey(Schema.String),
  source: Schema.Literals(["default", "custom"]),
});
export type FwaiKeybinding = typeof FwaiKeybinding.Type;

export const FwaiKeybindingsInput = Schema.Struct({
  action: Schema.Literals(["list", "set", "remove", "reset"]),
  // Checked by the tool, not listed here: the command list would ride along with every thread.
  command: Schema.optionalKey(
    Schema.String.annotate({ description: "A command from `list`, such as `terminal.toggle`." }),
  ),
  key: Schema.optionalKey(KeybindingValue),
  when: Schema.optionalKey(KeybindingWhen),
  replace: Schema.optionalKey(
    Schema.Struct({ key: KeybindingValue, when: Schema.optionalKey(KeybindingWhen) }).annotate({
      description: "With `set`: the command's existing shortcut this one replaces.",
    }),
  ),
});
export type FwaiKeybindingsInput = typeof FwaiKeybindingsInput.Type;

export const FwaiKeybindingsResult = Schema.Struct({
  /** `list`: every binding; otherwise the command's bindings after the change. */
  bindings: Schema.Array(FwaiKeybinding),
  /** `list`: commands with no shortcut. */
  unbound: Schema.optionalKey(Schema.Array(Schema.String)),
  issues: Schema.optionalKey(Schema.Array(ServerConfigIssue)),
});
export type FwaiKeybindingsResult = typeof FwaiKeybindingsResult.Type;
