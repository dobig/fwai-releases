// fwai: an agent checks for and installs a newer build of the server it runs on, as the "Update"
// button of a remote or headless server's settings does. The desktop app's own server updates
// with the desktop app instead.
import { type FwaiServerUpdateToolResult, OrchestratorMcpFailure } from "@t3tools/contracts";
import { cliReleaseChannelOf } from "@t3tools/shared/cliRelease";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

import packageJson from "../../../package.json" with { type: "json" };
import * as NpmRelease from "../../cloud/npmRelease.ts";
import * as ServerSelfUpdate from "../../cloud/selfUpdate.ts";
import { compareExactServiceVersions } from "../../cloud/serviceProtocol.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";

/** The update restarts the server; the agent's answer goes out first. */
export const UPDATE_START_DELAY = Duration.seconds(2);

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const failed = (error: { readonly message: string }) =>
  new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message });

const currentVersion = packageJson.version;

const method = Effect.gen(function* () {
  const descriptor = yield* (yield* ServerEnvironment.ServerEnvironment).getDescriptor;
  return descriptor.capabilities.serverSelfUpdate ?? null;
});

/** The newest release on this server's track (Stable or Nightly), and whether it is newer. */
export const check = Effect.fn("FwaiServerUpdate.check")(function* () {
  const spec = cliReleaseChannelOf(currentVersion) === "nightly" ? "nightly" : "latest";
  const newest = yield* (yield* NpmRelease.NpmRelease).get({ spec }).pipe(Effect.mapError(failed));
  return {
    currentVersion,
    method: yield* method,
    newest,
    updateAvailable:
      newest !== null && compareExactServiceVersions(newest.version, currentVersion) > 0,
  } satisfies FwaiServerUpdateToolResult;
});

/**
 * Downloads and checks `targetVersion` (the newest by default) while the agent waits, then,
 * once its answer is out, hands the server to the launcher, which restarts it on that version.
 * Threads continue after the restart only as `continueThreadsAfterServerUpdate` says.
 */
export const update = Effect.fn("FwaiServerUpdate.update")(function* (targetVersion?: string) {
  const selfUpdate = yield* ServerSelfUpdate.ServerSelfUpdate;
  const updateMethod = yield* method;
  if (updateMethod === "desktop-managed") {
    return yield* invalid(
      "This is the desktop app's own server; it updates with the desktop app on that computer.",
    );
  }
  if (updateMethod === null) {
    return yield* invalid(
      "This server cannot update itself: it does not run under the background service (`t3 service install` on its machine).",
    );
  }
  const found = yield* check();
  const target = targetVersion ?? found.newest?.version;
  if (target === undefined) return yield* invalid("No release was found to update to.");
  if (targetVersion === undefined && found.updateAvailable !== true) {
    return yield* invalid(`This server already runs ${currentVersion}, the newest release.`);
  }
  const input = {
    targetVersion: target,
    ...(found.newest?.version === target && found.newest.databaseMigration !== undefined
      ? { targetDatabaseMigration: found.newest.databaseMigration }
      : {}),
  };
  yield* selfUpdate.update({ ...input, stageOnly: true }).pipe(Effect.mapError(failed));
  yield* selfUpdate.update(input).pipe(
    Effect.delay(UPDATE_START_DELAY),
    Effect.catch((error) =>
      Effect.logWarning("An agent's server update failed.", { reason: error.message }),
    ),
    Effect.forkDetach,
  );
  return {
    currentVersion,
    method: updateMethod,
    updatingTo: target,
  } satisfies FwaiServerUpdateToolResult;
});
