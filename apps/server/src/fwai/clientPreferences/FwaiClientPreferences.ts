// fwai: the client preferences channel (dobig/fwai_code#631). Pushes are kept in the server's
// settings, each key with its own push time, and reach clients with the settings they already
// subscribe to; a client adopts each push once. Reports of what clients have in effect are kept in
// memory per connection and dropped when it closes.
import {
  type AuthAccountPrincipal,
  type AuthSessionId,
  FWAI_CLIENT_PREFERENCE_BLOCKS,
  type FwaiClientPreferenceBlock,
  type FwaiClientPreferenceEntry,
  FwaiClientPreferencesError,
  type FwaiClientPreferencesPush,
  type FwaiClientPreferencesPushInput,
  type FwaiClientPreferencesReadInput,
  type FwaiClientPreferencesReadResult,
  type FwaiClientPreferencesReport,
  type FwaiReportedClientPreferences,
  fwaiClientPreferenceProblem,
  fwaiPushableClientPreferenceKeys,
  type ServerSettingsError,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

import * as ServerSettings from "../../serverSettings.ts";
import { isCollaboratorPrincipal } from "../../threadShare/ThreadAccessPolicy.ts";

/** A full ClientSettings report is a few kilobytes; this leaves room without letting one grow. */
const MAX_REPORT_JSON_LENGTH = 256 * 1024;
/** Every settings payload to every owner client carries the whole push; same room as a report. */
const MAX_PUSH_JSON_LENGTH = 256 * 1024;

export interface ClientPreferencesCaller {
  readonly principal?: AuthAccountPrincipal | undefined;
  readonly sessionId: AuthSessionId;
}

/** One WebSocket connection's reports. */
export interface ClientPreferencesConnection {
  readonly report: (
    input: FwaiClientPreferencesReport,
  ) => Effect.Effect<void, FwaiClientPreferencesError>;
}

export class FwaiClientPreferences extends Context.Service<
  FwaiClientPreferences,
  {
    /** Reports made through the connection are dropped when its scope closes. */
    readonly connect: (
      caller: ClientPreferencesCaller,
    ) => Effect.Effect<ClientPreferencesConnection, never, Scope.Scope>;
    /** The last report of every connected owner client. */
    readonly reported: Effect.Effect<ReadonlyArray<FwaiReportedClientPreferences>>;
    /** The ids of the clients reporting through `sessionId`'s connections. */
    readonly clientIdsOf: (sessionId: string) => Effect.Effect<ReadonlySet<string>>;
    /** What the server pushes now. */
    readonly pushed: Effect.Effect<FwaiClientPreferencesPush, ServerSettingsError>;
    /**
     * What is pushed and what each connected owner client has in effect, cut to `blocks` and
     * `keys`; without `keys`, also the keys a push may set.
     */
    readonly read: (
      filter: FwaiClientPreferencesReadInput,
      /** Marks this session's clients as `current`. */
      currentSessionId?: string,
    ) => Effect.Effect<FwaiClientPreferencesReadResult, ServerSettingsError>;
    /**
     * Pushes values to every owner client of the environment. Each key pushed gets a new push
     * time, so clients adopt it once even when the value is the same as before.
     */
    readonly push: (
      input: FwaiClientPreferencesPushInput,
    ) => Effect.Effect<FwaiClientPreferencesPush, FwaiClientPreferencesError | ServerSettingsError>;
  }
>()("t3/fwai/clientPreferences/FwaiClientPreferences") {}

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const invalid = (message: string) => new FwaiClientPreferencesError({ code: "invalid", message });

/** The newest push time in a push. ISO times from one server compare as strings. */
function latestSetAt(push: FwaiClientPreferencesPush): string {
  let latest = "";
  for (const block of FWAI_CLIENT_PREFERENCE_BLOCKS) {
    for (const entry of Object.values(push[block])) {
      if (entry.setAt > latest) latest = entry.setAt;
    }
  }
  return latest;
}

/** `values` cut to `keys`, when given. */
function pick<V>(
  values: { readonly [key: string]: V },
  keys: ReadonlySet<string> | undefined,
): Record<string, V> {
  if (keys === undefined) return { ...values };
  return Object.fromEntries(Object.entries(values).filter(([key]) => keys.has(key)));
}

/** One value per block in `blocks`, leaving out blocks `of` gives nothing for. */
function byBlock<V>(
  blocks: ReadonlyArray<FwaiClientPreferenceBlock>,
  of: (block: FwaiClientPreferenceBlock) => V | undefined,
): Partial<Record<FwaiClientPreferenceBlock, V>> {
  const result: Partial<Record<FwaiClientPreferenceBlock, V>> = {};
  for (const block of blocks) {
    const value = of(block);
    if (value !== undefined) result[block] = value;
  }
  return result;
}

/** A report's values cut to `filter`'s blocks and keys. */
export function fwaiClientPreferencesCut<
  R extends Partial<Record<FwaiClientPreferenceBlock, unknown>>,
>(
  report: R,
  filter: Pick<FwaiClientPreferencesReadInput, "blocks" | "keys">,
): Omit<R, FwaiClientPreferenceBlock> &
  Partial<Record<FwaiClientPreferenceBlock, Record<string, Schema.Json>>> {
  const blocks = filter.blocks ?? FWAI_CLIENT_PREFERENCE_BLOCKS;
  const keys = filter.keys === undefined ? undefined : new Set(filter.keys);
  const rest: Record<string, unknown> = { ...report };
  for (const block of FWAI_CLIENT_PREFERENCE_BLOCKS) delete rest[block];
  return {
    ...(rest as Omit<R, FwaiClientPreferenceBlock>),
    ...byBlock(blocks, (block) => {
      const values = report[block] as Record<string, Schema.Json> | undefined;
      return values === undefined ? undefined : pick(values, keys);
    }),
  };
}

/** The keys a push may set in each of `filter`'s blocks; none when it names keys. */
export const fwaiClientPreferenceFields = (
  filter: Pick<FwaiClientPreferencesReadInput, "blocks" | "keys">,
) =>
  filter.keys === undefined
    ? {
        fields: byBlock(filter.blocks ?? FWAI_CLIENT_PREFERENCE_BLOCKS, (block) => [
          ...fwaiPushableClientPreferenceKeys(block),
        ]),
      }
    : {};

interface Reported {
  readonly connection: object;
  readonly sessionId: AuthSessionId;
  readonly report: FwaiReportedClientPreferences;
}

const make = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  const writes = yield* Semaphore.make(1);
  const clients = new Map<string, Reported>();

  const connect: FwaiClientPreferences["Service"]["connect"] = Effect.fn(
    "FwaiClientPreferences.connect",
  )(function* (caller) {
    const connection = {};
    let clientId: string | null = null;
    const release = () => {
      if (clientId !== null && clients.get(clientId)?.connection === connection) {
        clients.delete(clientId);
      }
    };
    yield* Effect.addFinalizer(() => Effect.sync(release));
    const report = Effect.fn("FwaiClientPreferences.report")(function* (
      input: FwaiClientPreferencesReport,
    ) {
      if (isCollaboratorPrincipal(caller.principal)) {
        return yield* new FwaiClientPreferencesError({
          code: "not_owner",
          message: "Only the environment's owner reports client preferences.",
        });
      }
      const json = yield* encodeJson(input).pipe(
        Effect.mapError(() => invalid("The report is not JSON.")),
      );
      if (json.length > MAX_REPORT_JSON_LENGTH) {
        return yield* new FwaiClientPreferencesError({
          code: "too_large",
          message: "The report is too large.",
        });
      }
      // One client per connection: a different id replaces the connection's earlier one.
      if (clientId !== input.clientId) release();
      clientId = input.clientId;
      const reportedAt = DateTime.formatIso(yield* DateTime.now);
      clients.set(input.clientId, {
        connection,
        sessionId: caller.sessionId,
        report: { ...input, reportedAt },
      });
    });
    return { report };
  });

  const reported: FwaiClientPreferences["Service"]["reported"] = Effect.sync(() =>
    [...clients.values()].map(({ report }) => report),
  );

  const clientIdsOf: FwaiClientPreferences["Service"]["clientIdsOf"] = (sessionId) =>
    Effect.sync(
      () =>
        new Set(
          [...clients.values()]
            .filter((client) => client.sessionId === sessionId)
            .map(({ report }) => report.clientId),
        ),
    );

  const pushed: FwaiClientPreferences["Service"]["pushed"] = settings.getSettings.pipe(
    Effect.map((current) => current.fwaiClientPreferences),
  );

  const read: FwaiClientPreferences["Service"]["read"] = Effect.fn("FwaiClientPreferences.read")(
    function* (filter, currentSessionId) {
      const blocks = filter.blocks ?? FWAI_CLIENT_PREFERENCE_BLOCKS;
      const keys = filter.keys === undefined ? undefined : new Set(filter.keys);
      const current = yield* pushed;
      const reports = [...clients.values()].map(({ report, sessionId }) => {
        const { clientId, kind, name, reportedAt } = report;
        return fwaiClientPreferencesCut(
          {
            clientId,
            kind,
            name,
            reportedAt,
            ...(sessionId === currentSessionId ? { current: true } : {}),
            clientSettings: report.clientSettings,
            webPreferences: report.webPreferences,
            mobilePreferences: report.mobilePreferences,
          },
          filter,
        );
      });
      return {
        ...fwaiClientPreferenceFields(filter),
        pushed: byBlock(blocks, (block) => pick(current[block], keys)),
        clients: reports,
      };
    },
  );

  const push: FwaiClientPreferences["Service"]["push"] = Effect.fn("FwaiClientPreferences.push")(
    function* (input) {
      const problems: Array<string> = [];
      for (const block of FWAI_CLIENT_PREFERENCE_BLOCKS) {
        for (const [key, value] of Object.entries(input[block] ?? {})) {
          const problem = fwaiClientPreferenceProblem(block, key, value);
          if (problem !== null) problems.push(problem);
        }
      }
      if (problems.length > 0) return yield* invalid(problems.join(" "));
      return yield* writes.withPermits(1)(
        Effect.gen(function* () {
          const current = (yield* settings.getSettings).fwaiClientPreferences;
          // Strictly after every earlier push, so a client that adopted it adopts this one too.
          const now = yield* Clock.currentTimeMillis;
          const after = Option.match(DateTime.make(latestSetAt(current)), {
            onNone: () => now,
            onSome: (latest) => DateTime.toEpochMillis(latest) + 1,
          });
          const setAt = DateTime.formatIso(DateTime.makeUnsafe(Math.max(now, after)));
          const next = { ...current };
          for (const block of FWAI_CLIENT_PREFERENCE_BLOCKS) {
            const values = input[block];
            if (values === undefined) continue;
            const entries: Record<string, FwaiClientPreferenceEntry> = { ...current[block] };
            for (const [key, value] of Object.entries(values)) entries[key] = { value, setAt };
            next[block] = entries;
          }
          const json = yield* encodeJson(next).pipe(
            Effect.mapError(() => invalid("The values are not JSON.")),
          );
          if (json.length > MAX_PUSH_JSON_LENGTH) {
            return yield* new FwaiClientPreferencesError({
              code: "too_large",
              message: `Pushed preferences would take ${json.length} bytes; the limit is ${MAX_PUSH_JSON_LENGTH}.`,
            });
          }
          const saved = yield* settings.updateSettings({ fwaiClientPreferences: next });
          return saved.fwaiClientPreferences;
        }),
      );
    },
  );

  return FwaiClientPreferences.of({ connect, reported, clientIdsOf, pushed, read, push });
});

export const layer = Layer.effect(FwaiClientPreferences, make);
