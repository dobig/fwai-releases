// fwai: a desktop on this computer asks here for a local grant (FwaiDesktopLocalGrants). No
// session: the caller gets only a path, and the code in it is worth something only to a process
// that can read this server's state directory and holds the DPoP key it is bound to. Remote
// connections and web pages are refused so they cannot churn grants.
import {
  FWAI_DESKTOP_LOCAL_GRANT_PATH,
  FwaiDesktopLocalGrant,
  FwaiDesktopLocalGrantRequest,
} from "@t3tools/contracts";
import { isLocalLoopbackHost } from "@t3tools/shared/hostClassification";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import * as FwaiDesktopLocalGrants from "./FwaiDesktopLocalGrant.ts";

const FORWARDING_HEADERS = ["forwarded", "x-forwarded-for", "x-real-ip"] as const;

/** A direct connection from this computer, not one a proxy or tunnel on it forwarded. */
export const isDirectLoopbackRequest = (request: HttpServerRequest.HttpServerRequest) => {
  if (FORWARDING_HEADERS.some((header) => request.headers[header] !== undefined)) return false;
  return [request.remoteAddress, request.peerAddress].every(
    (address) =>
      Option.isSome(address) && isLocalLoopbackHost(address.value.replace(/^::ffff:/i, "")),
  );
};

/**
 * The desktop's main process sends JSON and no `Origin`. A browser sends `Origin` with every POST,
 * and the API's wildcard CORS would let a page send JSON, so `Origin` is what keeps pages out.
 */
export const isDesktopProcessRequest = (request: HttpServerRequest.HttpServerRequest) =>
  request.headers.origin === undefined &&
  (request.headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase() ===
    "application/json";

const encodeGrant = Schema.encodeSync(FwaiDesktopLocalGrant);

const makeRoute = (issue: FwaiDesktopLocalGrants.FwaiDesktopLocalGrants["Service"]["issue"]) =>
  HttpRouter.add(
    "POST",
    FWAI_DESKTOP_LOCAL_GRANT_PATH,
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      if (!isDirectLoopbackRequest(request) || !isDesktopProcessRequest(request)) {
        return HttpServerResponse.empty({ status: 403 });
      }
      const body = yield* HttpServerRequest.schemaBodyJson(FwaiDesktopLocalGrantRequest).pipe(
        Effect.option,
      );
      if (Option.isNone(body)) return HttpServerResponse.empty({ status: 400 });
      const grant = yield* issue(body.value.proofKeyThumbprint).pipe(Effect.option);
      if (Option.isNone(grant)) return HttpServerResponse.empty({ status: 500 });
      return HttpServerResponse.jsonUnsafe(encodeGrant(grant.value));
    }),
  );

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const grants = yield* FwaiDesktopLocalGrants.FwaiDesktopLocalGrants;
    return makeRoute(grants.issue);
  }),
).pipe(Layer.provide(FwaiDesktopLocalGrants.layer));
