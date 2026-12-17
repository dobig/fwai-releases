// fwai: "Your cloud environment is ready". The environment's own server adds it: it holds the
// notification center and sees its own tunnel answer. Once per boot (each container start is one;
// tini exits with the server), and only once reachable, so the unlinked first boot adds nothing.
import type { EnvironmentConnectReachability } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SecureRandom from "effect/crypto/SecureRandom";

import * as ConnectReachability from "../../cloud/ConnectReachability.ts";
import { isCloudEnvironment } from "../localExec/LocalExecService.ts";
import { FwaiNotificationCenter } from "./FwaiNotificationCenter.ts";

/** How often to look while the tunnel comes up, and for how long before giving up this boot. */
const READY_CHECK_INTERVAL = Duration.seconds(10);
const READY_CHECK_FOR = Duration.minutes(15);

export const cloudReadyNoticeId = (bootId: string) => `cloud-environment-ready:${bootId}`;

/** Waits for the first reachable check of this boot, then adds the item. */
export const watchCloudReady = Effect.fn("FwaiCloudReadyNotice.watch")(function* (input: {
  readonly bootId: string;
  readonly check: Effect.Effect<EnvironmentConnectReachability>;
}) {
  const center = yield* FwaiNotificationCenter;
  const untilReachable = Effect.gen(function* () {
    while ((yield* input.check).status !== "reachable") {
      yield* Effect.sleep(READY_CHECK_INTERVAL);
    }
  });
  const reached = yield* untilReachable.pipe(Effect.timeoutOption(READY_CHECK_FOR));
  if (Option.isNone(reached)) return;
  yield* center.addOwnInfo({
    id: cloudReadyNoticeId(input.bootId),
    kind: "info",
    at: DateTime.formatIso(yield* DateTime.now),
    subject: { type: "cloud-environment-ready" },
  });
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    if (!(yield* isCloudEnvironment.pipe(Effect.orDie))) return;
    const reachability = yield* ConnectReachability.ConnectReachability;
    const bootId = yield* (yield* SecureRandom.SecureRandom).uuidV4();
    yield* watchCloudReady({ bootId, check: reachability.check }).pipe(Effect.forkScoped);
  }),
);
