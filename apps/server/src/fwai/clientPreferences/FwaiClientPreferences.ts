// fwai: the client preferences channel (dobig/fwai_code#631). Pushes are kept in the server's
// settings, each key with its own push time, and reach clients with the settings they already
// subscribe to; a client adopts each push once. Reports of what clients have in effect are kept in
// memory per connection and dropped when it closes.
import {
  type AuthAccountPrincipal,
  type AuthSessionId,
  FWAI_CLIENT_PREFERENCE_BLOCKS,
  type FwaiClientPreferenceEntry,
  FwaiClientPreferencesError,
  type FwaiClientPreferencesPush,
  type FwaiClientPreferencesPushInput,
  type FwaiClientPreferencesReport,
  type FwaiReportedClientPreferences,
  fwaiClientPreferenceProblem,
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
    /** What the server pushes now. */
    readonly pushed: Effect.Effect<FwaiClientPreferencesPush, ServerSettingsError>;
    /**
     * Pushes values to every owner client of the environment. Each key pushed gets a new push
     * time, so clients adopt it once even when the value is the same as before.
     */
    readonly push: (
      input: FwaiClientPreferencesPushInput,
    ) => Effect.Effect<FwaiClientPreferencesPush, FwaiClientPreferencesError | ServerSettingsError>;
  }
>()("t3/fwai/clientPreferences/FwaiClientPreferences") {}

const encodeReportJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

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

interface Reported {
  readonly connection: object;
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
      const json = yield* encodeReportJson(input).pipe(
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
      clients.set(input.clientId, { connection, report: { ...input, reportedAt } });
    });
    return { report };
  });

  const reported: FwaiClientPreferences["Service"]["reported"] = Effect.sync(() =>
    [...clients.values()].map(({ report }) => report),
  );

  const pushed: FwaiClientPreferences["Service"]["pushed"] = settings.getSettings.pipe(
    Effect.map((current) => current.fwaiClientPreferences),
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
          const saved = yield* settings.updateSettings({ fwaiClientPreferences: next });
          return saved.fwaiClientPreferences;
        }),
      );
    },
  );

  return FwaiClientPreferences.of({ connect, reported, pushed, push });
});

export const layer = Layer.effect(FwaiClientPreferences, make);
