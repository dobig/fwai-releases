// fwai: after a VPN or Wi-Fi change, an idle Claude or Codex session is reopened before its next
// turn instead of waiting minutes on its dead connection. Port of pingdotgg/t3code#62515
// (28f2c2db5c8); ProviderSessionManager only calls in here (`// fwai:` hooks).
import * as NodeDgram from "node:dgram";

import type { ProviderSessionId, ProviderThreadId, ThreadId } from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";

// A UDP connect only asks the OS for its route and sends nothing. The target is a documentation
// address, because a DNS server such as 1.1.1.1 can have its own route past a VPN.
const readInternetAddress = Effect.promise(async () => {
  const socket = NodeDgram.createSocket("udp4");
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once("error", reject);
      // Without a route this callback gets the error and no "error" event follows.
      socket.connect(443, "192.0.2.1", (error?: Error) => (error ? reject(error) : resolve()));
    });
    return socket.address().address;
  } finally {
    socket.close();
  }
}).pipe(Effect.catchCause(() => Effect.undefined));

/** The local IPv4 address new internet connections use; undefined offline and on Windows. */
export const InternetAddress = Context.Reference<Effect.Effect<string | undefined>>(
  "t3/orchestration-v2/fwai/fwaiNetworkChange/InternetAddress",
  {
    // Not tried on Windows yet: the UDP bind may make its firewall ask the user.
    defaultValue: () =>
      Effect.flatMap(HostProcess.isWindows, (windows) =>
        windows ? Effect.undefined : readInternetAddress,
      ),
  },
);

const NO_HARDWARE_ADDRESS = "00:00:00:00:00:00";

// An open connection dies when its network is gone, or when a tunnel (an interface without a
// hardware address) takes over or ends. It usually lives on between two network cards.
// A sandbox can forbid the list, and then no connection counts as dead.
const areOnNetworkCards = Effect.fn("ProviderSessionManager.areOnNetworkCards")(
  function* (addresses: ReadonlyArray<string | undefined>) {
    const networkInterfaces = yield* HostProcess.NetworkInterfaces;
    const entries = Object.values(networkInterfaces()).flat();
    const cards = entries.filter((entry) => entry?.mac !== NO_HARDWARE_ADDRESS);
    return addresses.every((address) => cards.some((card) => card?.address === address));
  },
  Effect.catchCause(() => Effect.succeed(true)),
);

/** The address each thread's connection was opened from, per live session process. */
const addressesByRuntime = new WeakMap<
  ProviderAdapter.ProviderAdapterSessionRuntime,
  Map<ThreadId, string | undefined>
>();

/** Called once a fresh session is open, so its first reuse can tell the network changed. */
export const remember = Effect.fn("ProviderSessionManager.rememberNetwork")(function* (
  runtime: ProviderAdapter.ProviderAdapterSessionRuntime,
  threadId: ThreadId,
) {
  if (runtime.releaseOnNetworkChange === undefined) return;
  const address = yield* yield* InternetAddress;
  const addresses = addressesByRuntime.get(runtime) ?? new Map();
  addresses.set(threadId, address);
  addressesByRuntime.set(runtime, addresses);
});

interface NetworkSession {
  readonly runtime: ProviderAdapter.ProviderAdapterSessionRuntime;
  readonly attachedThreadIds: ReadonlySet<ThreadId>;
  readonly supportsMultipleProviderThreads: boolean;
  readonly idleFiber: Fiber.Fiber<unknown, unknown> | null;
  readonly idleThreadUnloads: ReadonlyMap<
    ProviderThreadId,
    {
      readonly threadId: ThreadId;
      readonly generation: number;
      readonly fiber: Fiber.Fiber<void, never> | null;
    }
  >;
}

interface IdleRelease<E, R> {
  readonly releaseIfStillIdle: (input: {
    readonly providerSessionId: ProviderSessionId;
    readonly idleFiber: Fiber.Fiber<unknown, unknown>;
  }) => Effect.Effect<unknown, E, R>;
  readonly unloadIdleThread: (input: {
    readonly providerSessionId: ProviderSessionId;
    readonly threadId: ThreadId;
    readonly providerThreadId: ProviderThreadId;
    readonly generation: number;
  }) => Effect.Effect<void | "retry", E, R>;
}

/**
 * Before a turn reuses a live session: when the machine's address moved off the network the
 * thread's connection was opened on, runs the idle release now, with its guards for running
 * turns, background work and dev servers. A shared process only unloads this thread.
 */
export const dropDeadConnection = Effect.fn("ProviderSessionManager.dropDeadConnection")(function* <
  E,
  R,
>(
  current: Effect.Effect<NetworkSession | undefined>,
  threadId: ThreadId,
  release: IdleRelease<E, R>,
) {
  const entry = yield* current;
  const mayRelease = entry?.runtime.releaseOnNetworkChange;
  if (entry === undefined || mayRelease === undefined) return;
  const { runtime } = entry;
  const now = yield* yield* InternetAddress;
  const addresses = addressesByRuntime.get(runtime) ?? new Map<ThreadId, string | undefined>();
  addressesByRuntime.set(runtime, addresses);
  // A thread attached since has its connection opened on the current network.
  for (const attached of addresses.keys()) {
    if (!entry.attachedThreadIds.has(attached)) addresses.delete(attached);
  }
  const last = addresses.get(threadId) ?? now;
  const dead = now !== undefined && last !== now && !(yield* areOnNetworkCards([last, now]));
  // A session that is kept waits this once, then has a new connection.
  addresses.set(threadId, dead ? now : last);
  if (!dead || !(yield* mayRelease)) return;
  // The probes yield, and activity meanwhile replaces the idle timer the release must match.
  const latest = yield* current;
  if (latest?.runtime !== runtime) return;
  yield* Effect.logInfo("orchestration-v2.driver-session.network-changed", {
    providerSessionId: runtime.providerSessionId,
    threadId,
  });
  const { providerSessionId } = runtime;
  // The session leaves the live map first, so a Stop midway would leave its process running.
  yield* Effect.uninterruptible(
    Effect.gen(function* () {
      if (!latest.supportsMultipleProviderThreads && latest.idleFiber !== null) {
        yield* release.releaseIfStillIdle({ providerSessionId, idleFiber: latest.idleFiber });
      }
      for (const [providerThreadId, pending] of latest.idleThreadUnloads) {
        if (pending.threadId !== threadId) continue;
        const { generation } = pending;
        const outcome = yield* release.unloadIdleThread({
          providerSessionId,
          threadId,
          providerThreadId,
          generation,
        });
        const unloaded =
          (yield* current)?.idleThreadUnloads.get(providerThreadId)?.generation !== generation;
        // Its timer would otherwise unload a later load that reuses this generation.
        if (outcome !== "retry" && unloaded && pending.fiber !== null) {
          yield* Fiber.interrupt(pending.fiber);
        }
      }
    }),
  ).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("orchestration-v2.driver-session.network-release-failed", {
        providerSessionId,
        threadId,
        cause,
      }),
    ),
  );
});
