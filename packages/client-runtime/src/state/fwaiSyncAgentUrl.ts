import { type EnvironmentId, FWAI_SYNC_AGENT_PATH } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import type { HttpClient } from "effect/http";
import { Atom, AtomRegistry } from "effect/reactivity";

import { issueWebSocketTicketWithFallback } from "../authorization/remote.ts";
import * as RemoteEnvironmentAuthorization from "../authorization/service.ts";
import type { PreparedConnection } from "../connection/model.ts";
import { environmentEndpointUrl } from "../environment/endpoint.ts";
import * as ManagedRelay from "../relay/managedRelay.ts";
import { executeAuthenticatedEnvironmentHttpRequest } from "./environmentHttpAuth.ts";

const TICKET_TIMEOUT_MS = 8_000;

/**
 * The sync agent socket authenticates like `/ws`: an `rpc` ticket, plus for a DPoP session a
 * proof for the upgrade that names the socket path (so the query the desktop appends is free).
 */
const syncAgentUrl = Effect.fn("clientRuntime.state.fwaiSyncAgentUrl")(function* (
  prepared: PreparedConnection,
) {
  const signer = yield* Effect.serviceOption(ManagedRelay.ManagedRelayDpopSigner);
  const remoteAuthorization = yield* Effect.serviceOption(
    RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization,
  );
  const ticket = yield* issueWebSocketTicketWithFallback(
    "rpc",
    (use) =>
      executeAuthenticatedEnvironmentHttpRequest({
        prepared,
        signer,
        remoteAuthorization,
        group: "auth",
        method: "POST",
        url: (urls) =>
          use === undefined ? urls.webSocketTicket() : urls.webSocketTicketFor({ params: { use } }),
        timeoutMs: TICKET_TIMEOUT_MS,
        request: ({ client, headers }) =>
          use === undefined
            ? client.webSocketTicket({ headers })
            : client.webSocketTicketFor({ headers, params: { use } }),
      }),
    false,
  );
  const url = new URL(
    environmentEndpointUrl(prepared.httpBaseUrl, FWAI_SYNC_AGENT_PATH).replace(/^http/, "ws"),
  );
  url.searchParams.set("wsTicket", Redacted.value(ticket.ticket));
  if (prepared.httpAuthorization?._tag === "Dpop" && Option.isSome(signer)) {
    const proof = yield* signer.value.createProof({
      method: "GET",
      url: `${url.protocol === "wss:" ? "https:" : "http:"}//${url.host}${url.pathname}`,
      accessToken: Redacted.value(ticket.ticket),
    });
    url.searchParams.set("dpop", proof);
  }
  return url.toString();
});

/**
 * Reads an environment's cloud sync agent URL for the desktop's Mutagen transport. A fresh
 * ticket per call: Mutagen connects rarely, a DPoP proof is single-use, and the route in use
 * after a switch is the one the prepared connection names now.
 */
export function createFwaiSyncAgentUrlReader<R, E>(input: {
  readonly runtime: Atom.AtomRuntime<HttpClient.HttpClient | R, E>;
  readonly registry: AtomRegistry.AtomRegistry;
  readonly preparedConnectionAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<Option.Option<PreparedConnection>>;
}) {
  const accessAtom = Atom.family((environmentId: EnvironmentId) =>
    input.runtime
      .atom((get) => {
        const prepared = Option.getOrNull(get(input.preparedConnectionAtom(environmentId)));
        // Mid-reconnect, wait for the connection; the read times out.
        if (prepared === null) return Effect.never;
        // A cookie session cannot ride a non-browser socket, so only ticketed connections sync.
        if (prepared.httpAuthorization === null) return Effect.succeed(null);
        return syncAgentUrl(prepared);
      })
      .pipe(Atom.setIdleTTL(10_000), Atom.withLabel(`fwai-sync-agent-access:${environmentId}`)),
  );

  return (environmentId: EnvironmentId): Promise<string | null> =>
    Effect.runPromise(
      Effect.gen(function* () {
        const atom = accessAtom(environmentId);
        if (!input.registry.get(atom).waiting) input.registry.refresh(atom);
        return yield* AtomRegistry.getResult(input.registry, atom, { suspendOnWaiting: true });
      }).pipe(
        Effect.timeout("10 seconds"),
        Effect.orElseSucceed(() => null),
      ),
    );
}
