// fwai: a thread copy's git bundle. The URL is signed, short-lived and bound to the session that
// exported it; it serves once. The session must still be live, hold `filesystem:read` (the bundle
// carries untracked files), and not be a collaborator's on a shared thread.
import { AuthFilesystemReadScope, THREAD_COPY_BUNDLE_ROUTE_PREFIX } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import { authenticateMediaRequest } from "../../auth/http.ts";
import { requestUrl } from "../../requestUrl.ts";
import { rejectCollaboratorSession } from "../http/collaboratorAccess.ts";
import * as ThreadCopyBundles from "./ThreadCopyBundles.ts";

const BUNDLE_CONTENT_TYPE = "application/x-git-bundle";

const handleBundleDownload = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  // The router answers HEAD with this GET route; a probe must not spend the one download.
  if (request.method !== "GET") {
    return HttpServerResponse.empty({ status: 405, headers: { allow: "GET" } });
  }
  const url = requestUrl(request);
  if (Option.isNone(url)) return HttpServerResponse.text("Bad Request", { status: 400 });
  const session = yield* authenticateMediaRequest(AuthFilesystemReadScope).pipe(
    Effect.tap(rejectCollaboratorSession),
    Effect.result,
  );
  if (session._tag === "Failure") {
    const status = session.failure._tag === "EnvironmentAuthInvalidError" ? 401 : 403;
    return HttpServerResponse.empty({ status });
  }
  const token = url.value.pathname.slice(`${THREAD_COPY_BUNDLE_ROUTE_PREFIX}/`.length);
  const bundles = yield* ThreadCopyBundles.ThreadCopyBundles;
  const bundle = token === "" ? null : yield* bundles.take(token, session.success.sessionId);
  if (bundle === null) return HttpServerResponse.text("Not Found", { status: 404 });
  return HttpServerResponse.stream(bundle.bytes, {
    contentType: BUNDLE_CONTENT_TYPE,
    contentLength: bundle.sizeBytes,
    headers: {
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
});

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const bundles = yield* ThreadCopyBundles.ThreadCopyBundles;
    return HttpRouter.add(
      "GET",
      `${THREAD_COPY_BUNDLE_ROUTE_PREFIX}/*`,
      handleBundleDownload.pipe(
        Effect.provideService(EnvironmentAuth.EnvironmentAuth, auth),
        Effect.provideService(ThreadCopyBundles.ThreadCopyBundles, bundles),
      ),
      { redactedParams: ["*"] },
    );
  }),
);
