// fwai: a plugin archive's upload. The URL is single-use, short-lived and bound to the session
// that prepared it; the session must still be live, may write settings, and is not a
// collaborator's. The body is streamed to the staging folder and refused past its declared size.
import { AuthSettingsWriteScope, FWAI_PLUGIN_UPLOAD_ROUTE_PREFIX } from "@t3tools/contracts";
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
import { FwaiPluginService } from "./FwaiPluginService.ts";

const handlePluginUpload = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const url = requestUrl(request);
  if (Option.isNone(url)) return HttpServerResponse.text("Bad Request", { status: 400 });
  const session = yield* authenticateMediaRequest(AuthSettingsWriteScope).pipe(
    Effect.tap(rejectCollaboratorSession),
    Effect.result,
  );
  if (session._tag === "Failure") {
    const status = session.failure._tag === "EnvironmentAuthInvalidError" ? 401 : 403;
    return HttpServerResponse.empty({ status });
  }
  const uploadId = url.value.pathname.slice(`${FWAI_PLUGIN_UPLOAD_ROUTE_PREFIX}/`.length);
  if (!/^[\w-]+$/u.test(uploadId)) return HttpServerResponse.text("Not Found", { status: 404 });
  const plugins = yield* FwaiPluginService;
  const stored = yield* plugins.receiveUpload(uploadId, session.success.sessionId, request.stream);
  return stored.ok
    ? HttpServerResponse.empty({ status: 204 })
    : HttpServerResponse.text(stored.detail, { status: stored.status });
});

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const plugins = yield* FwaiPluginService;
    return HttpRouter.add(
      "POST",
      `${FWAI_PLUGIN_UPLOAD_ROUTE_PREFIX}/*`,
      handlePluginUpload.pipe(
        Effect.provideService(EnvironmentAuth.EnvironmentAuth, auth),
        Effect.provideService(FwaiPluginService, plugins),
      ),
      { redactedParams: ["*"] },
    );
  }),
);
