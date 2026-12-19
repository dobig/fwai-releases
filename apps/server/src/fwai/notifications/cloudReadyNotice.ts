// fwai: "Your cloud environment is ready". The environment's own server adds it: it holds the
// notification center and sees its own tunnel answer. Once per environment, the first time it is
// reachable: a marker file in the state dir keeps restarts (rollouts, reboots) from adding it again.
import type { EnvironmentConnectReachability } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ConnectReachability from "../../cloud/ConnectReachability.ts";
import { ServerConfig } from "../../config.ts";
import { isCloudEnvironment } from "../localExec/LocalExecService.ts";
import { FwaiNotificationCenter } from "./FwaiNotificationCenter.ts";

/** How often to look while the tunnel comes up, and for how long before giving up this boot. */
const READY_CHECK_INTERVAL = Duration.seconds(10);
const READY_CHECK_FOR = Duration.minutes(15);

export const CLOUD_READY_NOTICE_ID = "cloud-environment-ready";
const CLOUD_READY_MARKER_FILE = "fwai-cloud-ready-notice-sent";

/**
 * Unless the marker says it was sent, waits for the first reachable check of this boot, adds the
 * item, and then writes the marker. A boot that gives up leaves no marker, so the next one tries.
 */
export const watchCloudReady = Effect.fn("FwaiCloudReadyNotice.watch")(function* (input: {
  readonly markerPath: string;
  readonly check: Effect.Effect<EnvironmentConnectReachability>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const center = yield* FwaiNotificationCenter;
  const sent = yield* fs.exists(input.markerPath).pipe(Effect.option);
  if (Option.isNone(sent)) {
    return yield* Effect.logWarning("cloud ready notice marker could not be read", {
      path: input.markerPath,
    });
  }
  if (sent.value) return;
  const untilReachable = Effect.gen(function* () {
    while ((yield* input.check).status !== "reachable") {
      yield* Effect.sleep(READY_CHECK_INTERVAL);
    }
  });
  const reached = yield* untilReachable.pipe(Effect.timeoutOption(READY_CHECK_FOR));
  if (Option.isNone(reached)) return;
  const at = DateTime.formatIso(yield* DateTime.now);
  const kept = yield* center.addOwnInfo({
    id: CLOUD_READY_NOTICE_ID,
    kind: "info",
    at,
    subject: { type: "cloud-environment-ready" },
  });
  if (!kept) return;
  yield* fs
    .writeFileString(input.markerPath, `${at}\n`)
    .pipe(
      Effect.catch((cause) =>
        Effect.logWarning("cloud ready notice marker could not be written", { cause }),
      ),
    );
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    if (!(yield* isCloudEnvironment.pipe(Effect.orDie))) return;
    const reachability = yield* ConnectReachability.ConnectReachability;
    const { stateDir } = yield* ServerConfig;
    const path = yield* Path.Path;
    yield* watchCloudReady({
      markerPath: path.join(stateDir, CLOUD_READY_MARKER_FILE),
      check: reachability.check,
    }).pipe(Effect.forkScoped);
  }),
);
