// fwai: upstream peer links (linked environments) stay off on the server, not only in the UI.
// fwai's linked threads (`links.*`, `link_task.*`, `fwai_link_*`, `/api/link/envelope`) are separate.
import {
  AuthAccessReadScope,
  AuthAccessWriteScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  type AuthEnvironmentScope,
  EnvironmentAuthorizationError,
  PEER_LINK_THREAD_HISTORY_ROUTE,
  PEER_LINK_THREAD_ITEM_ROUTE,
  PEER_LINK_THREAD_STREAM_ROUTE,
  WS_METHODS,
} from "@t3tools/contracts";
import { PEER_LINK_MCP_TOOLS } from "@t3tools/shared/fwaiPeerLinks";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import { FWAI_PEER_LINKS } from "./fwaiFeatures.ts";

export const PEER_LINKS_NOT_ENABLED_MESSAGE =
  "Linked environments (peer links) are not enabled in fwai.";

/** Upstream's peer link and thread handoff RPCs, with the scope each one asks for. */
const PEER_LINK_RPC_SCOPES: Readonly<Record<string, AuthEnvironmentScope>> = {
  [WS_METHODS.peerLinksList]: AuthAccessReadScope,
  [WS_METHODS.peerLinksNames]: AuthOrchestrationReadScope,
  [WS_METHODS.peerLinksLink]: AuthAccessWriteScope,
  [WS_METHODS.peerLinksUnlink]: AuthAccessWriteScope,
  [WS_METHODS.peerLinksAnswerRequest]: AuthAccessWriteScope,
  [WS_METHODS.peerLinksSubscribeThread]: AuthOrchestrationReadScope,
  [WS_METHODS.peerLinksThreadHistoryPage]: AuthOrchestrationReadScope,
  [WS_METHODS.peerLinksThreadItem]: AuthOrchestrationReadScope,
  [WS_METHODS.peerLinksPairClient]: AuthAccessWriteScope,
  [WS_METHODS.peerLinksPairLink]: AuthAccessWriteScope,
  [WS_METHODS.threadHandoffOptions]: AuthOrchestrationReadScope,
  [WS_METHODS.threadHandoffStart]: AuthOrchestrationOperateScope,
  [WS_METHODS.threadHandoffCancel]: AuthOrchestrationOperateScope,
  [WS_METHODS.threadHandoffAdopt]: AuthOrchestrationOperateScope,
};

/** Refuses a peer link RPC; every one of them declares `EnvironmentAuthorizationError`. */
export const refusePeerLinkRpc = (
  method: string,
): Effect.Effect<void, EnvironmentAuthorizationError> => {
  const requiredScope = FWAI_PEER_LINKS ? undefined : PEER_LINK_RPC_SCOPES[method];
  return requiredScope === undefined
    ? Effect.void
    : Effect.fail(
        new EnvironmentAuthorizationError({
          message: PEER_LINKS_NOT_ENABLED_MESSAGE,
          requiredScope,
        }),
      );
};

/**
 * Upstream gates every peer link path (link sessions on `/mcp`, MCP OAuth for links, pairing,
 * linking) on a managed policy's `linkedEnvironments` limit; fwai adds this denial after each
 * of those checks. The CLI runtime (server and `fwai environment`) provides it; tests that build
 * the peer layers directly see links on, as upstream's do.
 */
export const LinkDenial = Context.Reference<string | undefined>("t3/fwai/peerLinksOff/LinkDenial", {
  defaultValue: () => undefined,
});

/** Holds peer links off for everything `effect` builds. */
export const provideLinkDenial = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  FWAI_PEER_LINKS
    ? effect
    : Effect.provideService(effect, LinkDenial, PEER_LINKS_NOT_ENABLED_MESSAGE);

const PEER_LINK_HTTP_PATHS: ReadonlySet<string> = new Set([
  "/api/peer-link/client-pairing",
  PEER_LINK_THREAD_STREAM_ROUTE,
  PEER_LINK_THREAD_HISTORY_ROUTE,
  PEER_LINK_THREAD_ITEM_ROUTE,
]);

const isPeerLinkHttpPath = (url: string): boolean =>
  PEER_LINK_HTTP_PATHS.has(url.split("?", 1)[0] ?? "");

/** Answers upstream's peer link HTTP routes before they run. */
export const layerHttp = HttpRouter.middleware(
  (httpEffect) =>
    Effect.flatMap(HttpServerRequest.HttpServerRequest, (request) =>
      FWAI_PEER_LINKS || !isPeerLinkHttpPath(request.url)
        ? httpEffect
        : Effect.succeed(
            HttpServerResponse.jsonUnsafe(
              { error: "peer_links_not_enabled", message: PEER_LINKS_NOT_ENABLED_MESSAGE },
              { status: 403, headers: { "cache-control": "no-store" } },
            ),
          ),
    ),
  { global: true },
);

/** MCP tools the server leaves unregistered. Tests that build toolkits directly see them all. */
export const DisabledMcpTools = Context.Reference<ReadonlySet<string>>(
  "t3/fwai/peerLinksOff/DisabledMcpTools",
  { defaultValue: () => new Set() },
);

export const layerDisabledMcpTools = FWAI_PEER_LINKS
  ? Layer.empty
  : Layer.succeed(DisabledMcpTools, PEER_LINK_MCP_TOOLS);
