// cloudflared registers through the China edge, and restarts direct when it does not.
import { CN_EDGE_TUNNEL_EDGES, cnEdgeEnabled } from "@t3tools/shared/fwaiCnEdge";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

const CN_EDGE_REGISTRATION_TIMEOUT = Duration.seconds(30);
const FORCE_KILL_AFTER = Duration.seconds(5);

interface Connector {
  readonly child: Pick<ChildProcessSpawner.ChildProcessHandle, "pid" | "kill">;
  readonly registered: Deferred.Deferred<void>;
}

/**
 * `TUNNEL_EDGE` takes the edge hostnames, never IPs (QUIC never completes its handshake on an IP),
 * and cloudflared opens one HA connection per distinct name. A user's own `TUNNEL_EDGE` wins.
 */
export const make = (env: Readonly<Record<string, string | undefined>>) => {
  const enabled = cnEdgeEnabled(env.T3CODE_FWAI_CN_EDGE) && !env.TUNNEL_EDGE?.trim();
  let lastEdgeConnector: Connector | null = null;
  let nextUsesEdge = false;

  return {
    /** Environment for the next start: direct right after a start through the edge never registered. */
    nextEnv: Effect.gen(function* () {
      const previous = lastEdgeConnector;
      lastEdgeConnector = null;
      const previousFailed = previous !== null && !(yield* Deferred.isDone(previous.registered));
      if (previousFailed) {
        yield* Effect.logWarning(
          "Relay client did not register through the China edge; starting it direct",
          { pid: Number(previous.child.pid) },
        );
      }
      nextUsesEdge = enabled && !previousFailed;
      return nextUsesEdge ? { TUNNEL_EDGE: CN_EDGE_TUNNEL_EDGES.join(",") } : {};
    }),
    /** Restarts a connector started through the edge if it has not registered in time. */
    watch: (connector: Connector): Effect.Effect<void> => {
      if (!nextUsesEdge) return Effect.void;
      nextUsesEdge = false;
      lastEdgeConnector = connector;
      return Deferred.await(connector.registered).pipe(
        Effect.timeoutOption(CN_EDGE_REGISTRATION_TIMEOUT),
        Effect.flatMap((registered) =>
          Option.isSome(registered)
            ? Effect.void
            : connector.child.kill({ forceKillAfter: FORCE_KILL_AFTER }).pipe(Effect.ignore),
        ),
      );
    },
  };
};
