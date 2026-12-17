// fwai: the computers a cloud environment has known (`fwai_local_devices`).
import {
  EnvironmentId,
  FwaiLocalArch,
  type FwaiLocalDeviceId,
  type FwaiLocalDeviceInfo,
  type FwaiLocalDeviceStatus,
  FwaiLocalPlatform,
  FwaiLocalShell,
  FwaiLocalSyncedFolder,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

export interface StoredLocalDevice {
  readonly info: FwaiLocalDeviceInfo;
  readonly status: FwaiLocalDeviceStatus;
  readonly firstSeenAt: string;
  readonly lastSeenAt: string;
}

interface Row {
  readonly device_id: string;
  readonly name: string;
  readonly environment_id: string | null;
  readonly platform: string;
  readonly os_version: string;
  readonly arch: string;
  readonly shell: string;
  readonly app_version: string | null;
  readonly enabled: number;
  readonly synced_folders_json: string;
  readonly first_seen_at: string;
  readonly last_seen_at: string;
}

const FoldersJson = Schema.fromJsonString(Schema.Array(FwaiLocalSyncedFolder));
const decodeFolders = Schema.decodeUnknownOption(FoldersJson);
const encodeFolders = Schema.encodeSync(FoldersJson);
const decodePlatform = Schema.decodeUnknownOption(FwaiLocalPlatform);
const decodeArch = Schema.decodeUnknownOption(FwaiLocalArch);
const decodeShell = Schema.decodeUnknownOption(FwaiLocalShell);

const fromRow = (row: Row): StoredLocalDevice | undefined => {
  const platform = decodePlatform(row.platform);
  const arch = decodeArch(row.arch);
  if (Option.isNone(platform) || Option.isNone(arch)) return undefined;
  return {
    info: {
      deviceId: row.device_id as FwaiLocalDeviceId,
      name: row.name,
      ...(row.environment_id === null
        ? {}
        : { environmentId: EnvironmentId.make(row.environment_id) }),
      platform: platform.value,
      osVersion: row.os_version,
      arch: arch.value,
      shell: Option.getOrElse(decodeShell(row.shell), () => "other" as const),
      ...(row.app_version === null ? {} : { appVersion: row.app_version }),
    },
    status: {
      enabled: row.enabled !== 0,
      syncedFolders: Option.getOrElse(decodeFolders(row.synced_folders_json), () => []),
    },
    firstSeenAt: row.first_seen_at,
    lastSeenAt: row.last_seen_at,
  };
};

export const listDevices = (sql: SqlClient.SqlClient) =>
  sql<Row>`
    SELECT * FROM fwai_local_devices ORDER BY last_seen_at DESC, device_id
  `.pipe(Effect.map((rows) => rows.flatMap((row) => fromRow(row) ?? [])));

/** Records a computer as it connects: what it says of itself, now as its last time seen. */
export const upsertDevice = (
  sql: SqlClient.SqlClient,
  info: FwaiLocalDeviceInfo,
  status: FwaiLocalDeviceStatus,
  at: string,
) =>
  sql`
    INSERT INTO fwai_local_devices (device_id, name, environment_id, platform, os_version, arch,
      shell, app_version, enabled, synced_folders_json, first_seen_at, last_seen_at)
    VALUES (${info.deviceId}, ${info.name}, ${info.environmentId ?? null}, ${info.platform},
      ${info.osVersion}, ${info.arch}, ${info.shell}, ${info.appVersion ?? null},
      ${status.enabled ? 1 : 0}, ${encodeFolders(status.syncedFolders)}, ${at}, ${at})
    ON CONFLICT (device_id) DO UPDATE SET
      name = excluded.name,
      environment_id = excluded.environment_id,
      platform = excluded.platform,
      os_version = excluded.os_version,
      arch = excluded.arch,
      shell = excluded.shell,
      app_version = excluded.app_version,
      enabled = excluded.enabled,
      synced_folders_json = excluded.synced_folders_json,
      last_seen_at = excluded.last_seen_at
  `.pipe(Effect.asVoid);

export const updateStatus = (
  sql: SqlClient.SqlClient,
  deviceId: FwaiLocalDeviceId,
  status: FwaiLocalDeviceStatus,
  at: string,
) =>
  sql`
    UPDATE fwai_local_devices SET
      name = COALESCE(${status.name ?? null}, name),
      enabled = ${status.enabled ? 1 : 0},
      synced_folders_json = ${encodeFolders(status.syncedFolders)},
      last_seen_at = ${at}
    WHERE device_id = ${deviceId}
  `.pipe(Effect.asVoid);

export const touchDevice = (sql: SqlClient.SqlClient, deviceId: FwaiLocalDeviceId, at: string) =>
  sql`UPDATE fwai_local_devices SET last_seen_at = ${at} WHERE device_id = ${deviceId}`.pipe(
    Effect.asVoid,
  );
