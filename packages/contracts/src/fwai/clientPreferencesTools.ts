// fwai: the MCP tools that read and push client preferences (dobig/fwai_code#634), over the
// channel in clientPreferences.ts.
import * as Schema from "effect/Schema";

import {
  FWAI_CLIENT_PREFERENCE_BLOCKS,
  FwaiClientKind,
  FwaiClientPreferenceEntry,
  FwaiClientPreferencesReport,
} from "./clientPreferences.ts";

/** Which clients a call reads or changes: the one this message came from (default), or all. */
export const FwaiClientPreferencesTarget = Schema.Literals(["current", "all"]).annotate({
  description:
    "`current` (default): only the client the user sent this message from, now. `all`: every client of the user, each when it next connects; not for the phone's Live Activities switch.",
});
export type FwaiClientPreferencesTarget = typeof FwaiClientPreferencesTarget.Type;

export const FwaiClientPreferenceBlockSchema = Schema.Literals(FWAI_CLIENT_PREFERENCE_BLOCKS);

const Key = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128));
const Values = Schema.Record(Key, Schema.Json);
const Entries = Schema.Record(Schema.String, FwaiClientPreferenceEntry);

export const FwaiClientPreferencesReadInput = Schema.Struct({
  target: Schema.optionalKey(FwaiClientPreferencesTarget),
  blocks: Schema.optionalKey(
    Schema.Array(FwaiClientPreferenceBlockSchema).annotate({
      description: "Only these blocks. Omit for all three.",
    }),
  ),
  keys: Schema.optionalKey(
    Schema.Array(Key)
      .check(Schema.isMaxLength(200))
      .annotate({ description: "Only these keys, in any block. Omit to list every key." }),
  ),
});
export type FwaiClientPreferencesReadInput = typeof FwaiClientPreferencesReadInput.Type;

const Blocks = <S extends Schema.Top>(schema: S) =>
  Schema.Struct({
    clientSettings: Schema.optionalKey(schema),
    webPreferences: Schema.optionalKey(schema),
    mobilePreferences: Schema.optionalKey(schema),
  });

/** A connected client's last report: the values it has in effect. */
export const FwaiClientPreferencesReadClient = Schema.Struct({
  clientId: Schema.String,
  kind: FwaiClientKind,
  name: Schema.String,
  reportedAt: Schema.String,
  /** The client this message came from. */
  current: Schema.optionalKey(Schema.Boolean),
  ...Blocks(Values).fields,
});

export const FwaiClientPreferencesReadResult = Schema.Struct({
  /** The keys a push may set in each block; listed when `keys` is omitted. */
  fields: Schema.optionalKey(Blocks(Schema.Array(Schema.String))),
  /** `all`: what the server pushes now, each key with its push time. */
  pushed: Schema.optionalKey(Blocks(Entries)),
  /** `all`: each connected client of the owner and what it has in effect. */
  clients: Schema.optionalKey(Schema.Array(FwaiClientPreferencesReadClient)),
  /** `current`: what the client this message came from has in effect now. */
  current: Schema.optionalKey(FwaiClientPreferencesReport),
});
export type FwaiClientPreferencesReadResult = typeof FwaiClientPreferencesReadResult.Type;

export const FwaiClientPreferencesUpdateInput = Schema.Struct({
  target: Schema.optionalKey(FwaiClientPreferencesTarget),
  clientSettings: Schema.optionalKey(
    Values.annotate({
      description:
        "Settings web and desktop share, by key: appearance, sidebar, diff and PR, chat, confirmations, browser, notifications, speech, voice, snapShot, language and more.",
    }),
  ),
  webPreferences: Schema.optionalKey(
    Values.annotate({
      description:
        "Web and desktop preferences by storage key, each with its stored JSON value: custom theme library, advanced fonts, project order, issue and PR saved views, Usage page, PR comment filter.",
    }),
  ),
  mobilePreferences: Schema.optionalKey(
    Values.annotate({
      description:
        "The mobile app's preferences: theme, fonts, navigation tabs, Enter behavior, project grouping, haptics, thread swipes and more.",
    }),
  ),
});
export type FwaiClientPreferencesUpdateInput = typeof FwaiClientPreferencesUpdateInput.Type;

export const FwaiClientPreferencesUpdateResult = Schema.Struct({
  /** `all`: the keys this call pushed, with their new push time. */
  pushed: Schema.optionalKey(Blocks(Entries)),
  /** `all`: owner clients connected now; the others adopt the push when they next connect. */
  connectedClients: Schema.optionalKey(Schema.Number),
  /** `current`: what the client this message came from has in effect after the change. */
  current: Schema.optionalKey(FwaiClientPreferencesReport),
  /** `current`: `block/key` of values that client did not take (another client's, or invalid). */
  rejected: Schema.optionalKey(Schema.Array(Schema.String)),
});
export type FwaiClientPreferencesUpdateResult = typeof FwaiClientPreferencesUpdateResult.Type;
