// fwai: Settings → Storage for agents: the last cleanup and the database's size, a cleanup now,
// and the offline database repair, which restarts the server.
import { type FwaiStorageToolResult, OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as DatabaseStorage from "../../persistence/DatabaseStorage.ts";
import * as StorageCleanup from "../../storageCleanup.ts";

const failed = (error: { readonly message: string }) =>
  new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message });

const databaseNow = Effect.gen(function* () {
  const database = yield* DatabaseStorage.DatabaseStorage;
  return Option.getOrNull(yield* Stream.runHead(database.status));
});

export const status = Effect.fn("FwaiStorage.status")(function* () {
  const cleanup = yield* (yield* StorageCleanup.StorageCleanup).latestReport;
  return { cleanup, database: yield* databaseNow } satisfies FwaiStorageToolResult;
});

/** Runs storage cleanup now, under the environment's storage settings. */
export const cleanup = Effect.fn("FwaiStorage.cleanup")(function* () {
  const report = yield* (yield* StorageCleanup.StorageCleanup).runNow.pipe(Effect.mapError(failed));
  return { cleanup: report, database: yield* databaseNow } satisfies FwaiStorageToolResult;
});

/**
 * Checks there is room, then restarts the server to compact its database. The restart waits for
 * this answer to go out first (DatabaseMaintenance.withReclaimOnExit).
 */
export const reclaimDatabase = Effect.fn("FwaiStorage.reclaimDatabase")(function* () {
  yield* (yield* DatabaseStorage.DatabaseStorage).requestReclaim.pipe(Effect.mapError(failed));
  return { ...(yield* status()), restarting: true } satisfies FwaiStorageToolResult;
});
