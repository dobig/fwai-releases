// fwai: the cloud environment's notification center tables (`fwai_notification_*`).
import {
  EnvironmentId,
  FWAI_NOTIFICATION_INFO_LIMIT,
  FWAI_NOTIFICATION_INFO_MAX_AGE_MS,
  type FwaiLocalDeviceId,
  type FwaiLocalDeviceRef,
  type FwaiNotificationDeviceReport,
  type FwaiNotificationItem,
  type FwaiNotificationRef,
  FwaiNotificationSubject,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

export interface StoredComputer {
  readonly device: FwaiLocalDeviceRef;
  readonly syncing: boolean;
  readonly lastReportAt: string;
}

export interface StoredItem {
  readonly deviceId: FwaiLocalDeviceId;
  readonly item: FwaiNotificationItem;
  readonly read: boolean;
}

interface ComputerRow {
  readonly device_id: string;
  readonly name: string;
  readonly environment_id: string | null;
  readonly syncing: number;
  readonly info_floor: string | null;
  readonly last_report_at: string;
}

interface ItemRow {
  readonly device_id: string;
  readonly item_id: string;
  readonly kind: string;
  readonly at: string;
  readonly subject_json: string;
  readonly read_at: string | null;
}

const isoAt = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

const SubjectJson = Schema.fromJsonString(FwaiNotificationSubject);
const decodeSubject = Schema.decodeUnknownOption(SubjectJson);
const encodeSubject = Schema.encodeSync(SubjectJson);

const itemOf = (row: ItemRow): StoredItem | undefined => {
  const subject = decodeSubject(row.subject_json);
  if (Option.isNone(subject) || (row.kind !== "action" && row.kind !== "info")) return undefined;
  return {
    deviceId: row.device_id as FwaiLocalDeviceId,
    item: { id: row.item_id, kind: row.kind, at: row.at, subject: subject.value },
    read: row.kind === "info" && row.read_at !== null,
  };
};

export const listComputers = (sql: SqlClient.SqlClient) =>
  sql<ComputerRow>`
    SELECT * FROM fwai_notification_computers ORDER BY last_report_at DESC, device_id
  `.pipe(
    Effect.map((rows) =>
      rows.map((row): StoredComputer => ({
        device: {
          deviceId: row.device_id as FwaiLocalDeviceId,
          name: row.name,
          ...(row.environment_id === null
            ? {}
            : { environmentId: EnvironmentId.make(row.environment_id) }),
        },
        syncing: row.syncing !== 0,
        lastReportAt: row.last_report_at,
      })),
    ),
  );

/** Every item not cleared, newest first. */
export const listItems = (sql: SqlClient.SqlClient) =>
  sql<ItemRow>`
    SELECT device_id, item_id, kind, at, subject_json, read_at FROM fwai_notification_items
    WHERE cleared_at IS NULL ORDER BY at DESC, device_id, item_id
  `.pipe(Effect.map((rows) => rows.flatMap((row) => itemOf(row) ?? [])));

export const findItem = (sql: SqlClient.SqlClient, ref: FwaiNotificationRef) =>
  sql<ItemRow>`
    SELECT device_id, item_id, kind, at, subject_json, read_at FROM fwai_notification_items
    WHERE device_id = ${ref.deviceId} AND item_id = ${ref.id} AND cleared_at IS NULL
  `.pipe(Effect.map((rows) => Option.fromUndefinedOr(rows[0] && itemOf(rows[0]))));

/** Records a computer as it connects, keeping what it reported before. */
export const upsertComputer = (sql: SqlClient.SqlClient, device: FwaiLocalDeviceRef, at: string) =>
  sql`
    INSERT INTO fwai_notification_computers (device_id, name, environment_id, syncing,
      last_report_at)
    VALUES (${device.deviceId}, ${device.name}, ${device.environmentId ?? null}, 0, ${at})
    ON CONFLICT (device_id) DO UPDATE SET
      name = excluded.name,
      environment_id = COALESCE(excluded.environment_id, environment_id),
      last_report_at = excluded.last_report_at
  `.pipe(Effect.asVoid);

/**
 * One report: the computer's action items replace its earlier ones, its info items are added once
 * each (older than the retention, or at or before what was dropped for the cap, they are not taken
 * again). Returns the action items that were not there before.
 */
export const applyReport = (
  sql: SqlClient.SqlClient,
  deviceId: FwaiLocalDeviceId,
  report: FwaiNotificationDeviceReport,
  nowMs: number,
) =>
  sql.withTransaction(
    Effect.gen(function* () {
      const at = isoAt(nowMs);
      const [computer] = yield* sql<ComputerRow>`
        SELECT * FROM fwai_notification_computers WHERE device_id = ${deviceId}
      `;
      yield* sql`
        UPDATE fwai_notification_computers SET
          name = COALESCE(${report.name ?? null}, name),
          syncing = ${report.syncing ? 1 : 0},
          last_report_at = ${at}
        WHERE device_id = ${deviceId}
      `;
      const previous = yield* sql<{ readonly item_id: string }>`
        SELECT item_id FROM fwai_notification_items
        WHERE device_id = ${deviceId} AND kind = 'action'
      `;
      const before = new Set(previous.map((row) => row.item_id));
      const keep = new Set(report.actions.map((item) => item.id));
      const gone = [...before].filter((id) => !keep.has(id));
      if (gone.length > 0) {
        yield* sql`
          DELETE FROM fwai_notification_items
          WHERE device_id = ${deviceId} AND kind = 'action' AND item_id IN ${sql.in(gone)}
        `;
      }
      const added: FwaiNotificationItem[] = [];
      for (const item of report.actions) {
        if (item.kind !== "action") continue;
        if (!before.has(item.id)) added.push(item);
        yield* sql`
          INSERT INTO fwai_notification_items (device_id, item_id, kind, at, subject_json,
            received_at)
          VALUES (${deviceId}, ${item.id}, 'action', ${item.at}, ${encodeSubject(item.subject)},
            ${at})
          ON CONFLICT (device_id, item_id) DO UPDATE SET
            kind = 'action', at = excluded.at, subject_json = excluded.subject_json
        `;
      }
      const oldest = isoAt(nowMs - FWAI_NOTIFICATION_INFO_MAX_AGE_MS);
      const floor = computer?.info_floor ?? null;
      for (const item of report.info) {
        if (item.kind !== "info" || item.at < oldest) continue;
        if (floor !== null && item.at <= floor) continue;
        yield* sql`
          INSERT OR IGNORE INTO fwai_notification_items (device_id, item_id, kind, at,
            subject_json, received_at)
          VALUES (${deviceId}, ${item.id}, 'info', ${item.at}, ${encodeSubject(item.subject)},
            ${at})
        `;
      }
      yield* prune(sql, nowMs);
      return added;
    }),
  );

/**
 * An info item the cloud environment adds about itself, once by id: adding it again (a restart
 * that sees the same thing) changes nothing. Whether it was new.
 */
export const addOwnInfo = (
  sql: SqlClient.SqlClient,
  deviceId: FwaiLocalDeviceId,
  item: FwaiNotificationItem,
  nowMs: number,
) =>
  sql.withTransaction(
    Effect.gen(function* () {
      const rows = yield* sql<{ readonly item_id: string }>`
        INSERT OR IGNORE INTO fwai_notification_items (device_id, item_id, kind, at, subject_json,
          received_at)
        VALUES (${deviceId}, ${item.id}, 'info', ${item.at}, ${encodeSubject(item.subject)},
          ${isoAt(nowMs)})
        RETURNING item_id
      `;
      yield* prune(sql, nowMs);
      return rows.length > 0;
    }),
  );

/**
 * Drops info items past the retention, and past the newest `FWAI_NOTIFICATION_INFO_LIMIT`
 * (cleared ones count: they keep a backfill from bringing an item back).
 */
const prune = Effect.fn("FwaiNotificationStore.prune")(function* (
  sql: SqlClient.SqlClient,
  nowMs: number,
) {
  const oldest = isoAt(nowMs - FWAI_NOTIFICATION_INFO_MAX_AGE_MS);
  yield* sql`DELETE FROM fwai_notification_items WHERE kind = 'info' AND at < ${oldest}`;
  const over = yield* sql<{ readonly device_id: string; readonly item_id: string; at: string }>`
      SELECT device_id, item_id, at FROM fwai_notification_items WHERE kind = 'info'
      ORDER BY at DESC, device_id, item_id LIMIT -1 OFFSET ${FWAI_NOTIFICATION_INFO_LIMIT}
    `;
  const floors = new Map<string, string>();
  for (const row of over) {
    const current = floors.get(row.device_id);
    if (current === undefined || row.at > current) floors.set(row.device_id, row.at);
    yield* sql`
        DELETE FROM fwai_notification_items
        WHERE device_id = ${row.device_id} AND item_id = ${row.item_id}
      `;
  }
  for (const [deviceId, at] of floors) {
    yield* sql`
        UPDATE fwai_notification_computers SET info_floor = ${at}
        WHERE device_id = ${deviceId} AND (info_floor IS NULL OR info_floor < ${at})
      `;
  }
});

const markInfo = (
  sql: SqlClient.SqlClient,
  refs: ReadonlyArray<FwaiNotificationRef>,
  column: "read_at" | "cleared_at",
  at: string,
) =>
  Effect.forEach(
    refs,
    (ref) =>
      column === "read_at"
        ? sql`
            UPDATE fwai_notification_items SET read_at = COALESCE(read_at, ${at})
            WHERE device_id = ${ref.deviceId} AND item_id = ${ref.id} AND kind = 'info'
          `
        : sql`
            UPDATE fwai_notification_items SET read_at = COALESCE(read_at, ${at}),
              cleared_at = COALESCE(cleared_at, ${at})
            WHERE device_id = ${ref.deviceId} AND item_id = ${ref.id} AND kind = 'info'
          `,
    { discard: true },
  );

/** Marks info items read; action items have no read state. */
export const markRead = (
  sql: SqlClient.SqlClient,
  refs: ReadonlyArray<FwaiNotificationRef>,
  at: string,
) => sql.withTransaction(markInfo(sql, refs, "read_at", at));

/** Clears info items; they stay as tombstones until pruned, so a backfill keeps them cleared. */
export const clear = (
  sql: SqlClient.SqlClient,
  refs: ReadonlyArray<FwaiNotificationRef>,
  at: string,
) => sql.withTransaction(markInfo(sql, refs, "cleared_at", at));
