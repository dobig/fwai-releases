// fwai: the cloud side of the sync barrier. Only the desktop holding a binding can flush it, so
// each keeps a `fwai.sync.serve` stream open per environment, registering its bindings; a flush is
// pushed down it and answered with `fwai.sync.reportFlush`. A local fwai server names its computer
// (`deviceId`): its bindings are replaced per computer and a flush can target one computer.
import {
  type AuthSessionId,
  type FwaiSyncBarrierBinding,
  FwaiSyncBindingRegistration,
  type FwaiSyncBindingSummary,
  type FwaiSyncFlushReport,
  type FwaiSyncFlushRequest,
  FwaiSyncRpcError,
  type FwaiSyncServeInput,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

/** A binding no desktop has held for this long is treated as gone (its desktop never said). */
const REGISTRATION_TTL = Duration.days(30);

/** How long a turn waits for the desktop; a flush is ~0.2 s on a good link. */
const TURN_FLUSH_TIMEOUT = Duration.seconds(5);

export interface FwaiSyncRegisteredBinding {
  readonly registration: FwaiSyncBindingRegistration;
  readonly sessionId: string;
  /** The computer holding it; null or absent when a desktop window registered it. */
  readonly deviceId?: string | null;
  /** When a desktop holding it was last connected; now while one is. */
  readonly lastSeenAt: DateTime.Utc;
  readonly online: boolean;
}

export interface FwaiSyncCaller {
  readonly sessionId: AuthSessionId;
}

export class FwaiSyncBarrier extends Context.Service<
  FwaiSyncBarrier,
  {
    /**
     * Registers a desktop's bindings and makes it their responder until `Scope` closes; the
     * stream carries the flush requests for it.
     */
    readonly connect: (
      caller: FwaiSyncCaller,
      input: FwaiSyncServeInput,
    ) => Effect.Effect<Stream.Stream<FwaiSyncFlushRequest>, FwaiSyncRpcError, Scope.Scope>;
    /** `connect` as one stream: the desktop's `fwai.sync.serve` channel. */
    readonly serve: (
      caller: FwaiSyncCaller,
      input: FwaiSyncServeInput,
    ) => Stream.Stream<FwaiSyncFlushRequest, FwaiSyncRpcError>;
    readonly reportFlush: (
      caller: FwaiSyncCaller,
      report: FwaiSyncFlushReport,
    ) => Effect.Effect<void, FwaiSyncRpcError>;
    /** Bindings whose folder holds `path` or lies inside it, on `deviceId` when given. */
    readonly bindingsFor: (
      path: string,
      deviceId?: string,
    ) => Effect.Effect<ReadonlyArray<FwaiSyncRegisteredBinding>>;
    /**
     * The binding's registration when `caller` is the session serving it right now (its local
     * server's link), else null: only that session may read or settle the binding's files.
     */
    readonly servedBy: (
      caller: FwaiSyncCaller,
      bindingId: string,
    ) => Effect.Effect<FwaiSyncBindingRegistration | null>;
    /** Every live binding with the last flush a turn asked for, for read-only clients. */
    readonly list: Effect.Effect<ReadonlyArray<FwaiSyncBindingSummary>>;
    /**
     * Flushes the desktops holding bindings that cover `path` (only `deviceId`'s when given), up to
     * `timeout` each; never fails. `deferEvents` keeps the safety events handed over for the next
     * flush without it, a turn's, since only a turn's context tells the agent about them.
     */
    readonly flush: (input: {
      readonly path: string;
      readonly timeout?: Duration.Input;
      readonly deviceId?: string;
      readonly deferEvents?: boolean;
      /** The flush after a `run_on_local` command: conflicts settle with the computer's version. */
      readonly handoff?: boolean;
    }) => Effect.Effect<ReadonlyArray<FwaiSyncBarrierBinding>>;
  }
>()("t3/fwai/sync/FwaiSyncBarrier") {}

const trimSlash = (path: string) => (path.length > 1 ? path.replace(/\/+$/, "") : path);

/** The binding's folder and `path` overlap: one holds the other. */
export const coversPath = (bindingPath: string, path: string) => {
  const binding = trimSlash(bindingPath);
  const target = trimSlash(path);
  return binding === target || target.startsWith(`${binding}/`) || binding.startsWith(`${target}/`);
};

const RegistrationJson = Schema.fromJsonString(FwaiSyncBindingRegistration);
const decodeRegistration = Schema.decodeUnknownOption(RegistrationJson);
const encodeRegistration = Schema.encodeEffect(RegistrationJson);

interface Responder {
  readonly connection: object;
  readonly sessionId: string;
  readonly offer: (request: FwaiSyncFlushRequest) => Effect.Effect<void>;
}

interface Pending {
  readonly connection: object;
  readonly sessionId: string;
  readonly answer: Deferred.Deferred<FwaiSyncFlushReport, "disconnected">;
}

interface Row {
  readonly binding_id: string;
  readonly session_id: string;
  readonly device_id: string | null;
  readonly payload_json: string;
  readonly last_seen_at: string;
}

interface Registered {
  readonly registration: FwaiSyncBindingRegistration;
  readonly sessionId: string;
  readonly deviceId: string | null;
  readonly lastSeenAt: DateTime.Utc;
}

/** What one `serve` call replaces: the same computer's bindings, or else the same session's. */
const ownedBy = (owner: { sessionId: string; deviceId: string | null }) => (entry: Registered) =>
  owner.deviceId === null
    ? entry.deviceId === null && entry.sessionId === owner.sessionId
    : entry.deviceId === owner.deviceId;

const storeError = (cause: unknown) =>
  Effect.logWarning("cloud sync bindings could not be saved", { cause }).pipe(
    Effect.andThen(
      Effect.fail(new FwaiSyncRpcError({ message: "Could not save the sync bindings." })),
    ),
  );

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const registered = new Map<string, Registered>();
  const responders = new Map<string, Responder>();
  const pending = new Map<string, Pending>();
  const lastFlushes = new Map<string, NonNullable<FwaiSyncBindingSummary["lastFlush"]>>();
  const deferred = new Map<string, NonNullable<FwaiSyncBarrierBinding["events"]>>();
  let requestCount = 0;

  const rows = yield* sql<Row>`
    SELECT binding_id, session_id, device_id, payload_json, last_seen_at FROM fwai_sync_bindings
  `.pipe(Effect.orElseSucceed((): ReadonlyArray<Row> => []));
  for (const row of rows) {
    const registration = decodeRegistration(row.payload_json);
    const lastSeenAt = DateTime.make(row.last_seen_at);
    if (Option.isNone(registration) || Option.isNone(lastSeenAt)) continue;
    registered.set(row.binding_id, {
      registration: registration.value,
      sessionId: row.session_id,
      deviceId: row.device_id,
      lastSeenAt: DateTime.toUtc(lastSeenAt.value),
    });
  }

  const touch = (bindingIds: ReadonlyArray<string>, at: DateTime.Utc) =>
    bindingIds.length === 0
      ? Effect.void
      : sql`UPDATE fwai_sync_bindings SET last_seen_at = ${DateTime.formatIso(at)}
            WHERE binding_id IN ${sql.in(bindingIds)}`.pipe(
          Effect.ignoreCause({ log: true, message: "cloud sync bindings could not be touched" }),
        );

  const register = Effect.fn("FwaiSyncBarrier.register")(function* (
    owner: { readonly sessionId: string; readonly deviceId: string | null },
    bindings: ReadonlyArray<FwaiSyncBindingRegistration>,
    at: DateTime.Utc,
  ) {
    const { sessionId, deviceId } = owner;
    const kept = new Set(bindings.map((binding) => binding.bindingId));
    const owned = ownedBy(owner);
    const dropped = [...registered]
      .filter(([id, entry]) => owned(entry) && !kept.has(id))
      .map(([id]) => id);
    const seen = DateTime.formatIso(at);
    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          if (dropped.length > 0) {
            yield* sql`DELETE FROM fwai_sync_bindings WHERE binding_id IN ${sql.in(dropped)}`;
          }
          for (const binding of bindings) {
            const payload = yield* encodeRegistration(binding);
            yield* sql`
              INSERT INTO fwai_sync_bindings
                (binding_id, session_id, device_id, payload_json, last_seen_at)
              VALUES (${binding.bindingId}, ${sessionId}, ${deviceId}, ${payload}, ${seen})
              ON CONFLICT (binding_id) DO UPDATE SET
                session_id = excluded.session_id,
                device_id = excluded.device_id,
                payload_json = excluded.payload_json,
                last_seen_at = excluded.last_seen_at
            `;
          }
        }),
      )
      .pipe(Effect.catch(storeError));
    for (const id of dropped) registered.delete(id);
    for (const binding of bindings) {
      registered.set(binding.bindingId, {
        registration: binding,
        sessionId,
        deviceId,
        lastSeenAt: at,
      });
    }
  });

  const connect: FwaiSyncBarrier["Service"]["connect"] = Effect.fn("FwaiSyncBarrier.connect")(
    function* (caller, input) {
      const queue = yield* Queue.unbounded<FwaiSyncFlushRequest>();
      const connection = {};
      const ids = input.bindings.map((binding) => binding.bindingId);
      yield* register(
        { sessionId: caller.sessionId, deviceId: input.deviceId ?? null },
        input.bindings,
        yield* DateTime.now,
      );
      yield* Effect.addFinalizer(() =>
        Effect.gen(function* () {
          const now = yield* DateTime.now;
          const owned = ids.filter((id) => responders.get(id)?.connection === connection);
          for (const id of owned) {
            responders.delete(id);
            const entry = registered.get(id);
            if (entry !== undefined) registered.set(id, { ...entry, lastSeenAt: now });
          }
          for (const [requestId, request] of pending) {
            if (request.connection !== connection) continue;
            pending.delete(requestId);
            yield* Deferred.fail(request.answer, "disconnected");
          }
          yield* touch(owned, now);
        }),
      );
      for (const id of ids) {
        responders.set(id, {
          connection,
          sessionId: caller.sessionId,
          offer: (request) => Queue.offer(queue, request).pipe(Effect.asVoid),
        });
      }
      yield* Effect.logInfo("cloud sync desktop connected", { bindings: ids.length });
      return Stream.fromQueue(queue);
    },
  );

  const serve: FwaiSyncBarrier["Service"]["serve"] = (caller, input) =>
    Stream.unwrap(connect(caller, input));

  const reportFlush: FwaiSyncBarrier["Service"]["reportFlush"] = Effect.fn(
    "FwaiSyncBarrier.reportFlush",
  )(function* (caller, report) {
    const request = pending.get(report.requestId);
    // Late answers (after a timeout) and other sessions' ids are dropped.
    if (request === undefined || request.sessionId !== caller.sessionId) return;
    pending.delete(report.requestId);
    yield* Deferred.succeed(request.answer, report);
  });

  const liveBindings = (keep: (entry: Registered) => boolean) =>
    Effect.map(DateTime.now, (now) =>
      [...registered.values()]
        .filter(keep)
        .map((entry): FwaiSyncRegisteredBinding => {
          const online = responders.has(entry.registration.bindingId);
          return {
            registration: entry.registration,
            sessionId: entry.sessionId,
            deviceId: entry.deviceId,
            lastSeenAt: online ? now : entry.lastSeenAt,
            online,
          };
        })
        .filter(
          (entry) =>
            entry.online ||
            DateTime.isGreaterThan(DateTime.addDuration(entry.lastSeenAt, REGISTRATION_TTL), now),
        ),
    );

  const bindingsFor: FwaiSyncBarrier["Service"]["bindingsFor"] = (path, deviceId) =>
    liveBindings(
      (entry) =>
        coversPath(entry.registration.remotePath, path) &&
        (deviceId === undefined || entry.deviceId === deviceId),
    );

  const servedBy: FwaiSyncBarrier["Service"]["servedBy"] = (caller, bindingId) =>
    Effect.sync(() =>
      responders.get(bindingId)?.sessionId === caller.sessionId
        ? (registered.get(bindingId)?.registration ?? null)
        : null,
    );

  const flushOne = Effect.fn("FwaiSyncBarrier.flushOne")(function* (
    binding: FwaiSyncRegisteredBinding,
    timeout: Duration.Input,
    handoff: boolean,
  ) {
    const { bindingId, remotePath } = binding.registration;
    const base = {
      bindingId,
      remotePath,
      lastSeenAt: DateTime.formatIso(binding.lastSeenAt),
      conflicts: [],
      problems: [],
      error: null,
    } satisfies Omit<FwaiSyncBarrierBinding, "outcome">;
    const responder = responders.get(bindingId);
    if (responder === undefined) return { ...base, outcome: "offline" as const };
    const requestId = `sync-flush-${++requestCount}`;
    const answer = yield* Deferred.make<FwaiSyncFlushReport, "disconnected">();
    pending.set(requestId, {
      connection: responder.connection,
      sessionId: responder.sessionId,
      answer,
    });
    yield* responder.offer({
      requestId,
      bindingId,
      timeoutMs: Math.max(0, Math.round(Duration.toMillis(timeout))),
      ...(handoff ? { handoff } : {}),
    });
    const report = yield* Deferred.await(answer).pipe(
      Effect.timeoutOption(timeout),
      Effect.result,
      Effect.ensuring(Effect.sync(() => pending.delete(requestId))),
    );
    if (report._tag === "Failure") return { ...base, outcome: "offline" as const };
    if (Option.isNone(report.success)) return { ...base, outcome: "timeout" as const };
    const answered = report.success.value;
    const detail = {
      ...base,
      conflicts: answered.conflicts,
      problems: answered.problems,
      error: answered.error,
      ...(answered.events === undefined ? {} : { events: answered.events }),
      ...(answered.hold === undefined ? {} : { hold: answered.hold }),
      ...(answered.paused === undefined ? {} : { paused: answered.paused }),
    };
    if (answered.error !== null) return { ...detail, outcome: "error" as const };
    return {
      ...detail,
      outcome: answered.flushed ? ("flushed" as const) : ("not-connected" as const),
    };
  });

  const flush: FwaiSyncBarrier["Service"]["flush"] = Effect.fn("FwaiSyncBarrier.flush")(
    function* (input) {
      const bindings = yield* bindingsFor(input.path, input.deviceId);
      if (bindings.length === 0) return [];
      const timeout = input.timeout ?? TURN_FLUSH_TIMEOUT;
      const flushed: ReadonlyArray<FwaiSyncBarrierBinding> = yield* Effect.forEach(
        bindings,
        (binding) => flushOne(binding, timeout, input.handoff === true),
        { concurrency: "unbounded" },
      );
      const results = flushed.map((result): FwaiSyncBarrierBinding => {
        const kept = deferred.get(result.bindingId) ?? [];
        const events = [...kept, ...(result.events ?? [])].slice(-200);
        if (input.deferEvents === true) {
          if (events.length > 0) deferred.set(result.bindingId, events);
          return result;
        }
        deferred.delete(result.bindingId);
        return events.length === 0 ? result : { ...result, events };
      });
      const at = DateTime.formatIso(yield* DateTime.now);
      for (const result of results) {
        lastFlushes.set(result.bindingId, {
          outcome: result.outcome,
          at,
          conflicts: result.conflicts.length,
        });
      }
      return results;
    },
  );

  const list: FwaiSyncBarrier["Service"]["list"] = Effect.map(
    liveBindings(() => true),
    (bindings) =>
      bindings.map(({ registration, deviceId, online, lastSeenAt }) => ({
        bindingId: registration.bindingId,
        remotePath: registration.remotePath,
        ...(registration.remoteProjectId === undefined
          ? {}
          : { remoteProjectId: registration.remoteProjectId }),
        ...(deviceId === null || deviceId === undefined ? {} : { deviceId }),
        online,
        lastSeenAt: DateTime.formatIso(lastSeenAt),
        lastFlush: lastFlushes.get(registration.bindingId) ?? null,
      })),
  );

  return FwaiSyncBarrier.of({
    connect,
    serve,
    reportFlush,
    bindingsFor,
    servedBy,
    list,
    flush,
  });
});

export const layer = Layer.effect(FwaiSyncBarrier, make);
