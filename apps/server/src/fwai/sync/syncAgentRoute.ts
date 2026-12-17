// fwai: the cloud sync agent socket. Owner sessions only: the agent reads and writes any file the
// server's OS user can, so it needs the scopes that already grant that.
import {
  AuthFilesystemWriteScope,
  AuthTerminalOperateScope,
  FWAI_SYNC_AGENT_PATH,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import { requestUrl } from "../../requestUrl.ts";
import { rejectCollaboratorSession } from "../http/collaboratorAccess.ts";
import * as FwaiSyncAgent from "./FwaiSyncAgent.ts";

const REQUIRED_SCOPES = [AuthTerminalOperateScope, AuthFilesystemWriteScope] as const;

export const makeRoute = (
  authenticate: EnvironmentAuth.EnvironmentAuth["Service"]["authenticateWebSocketUpgrade"],
  serve: FwaiSyncAgent.FwaiSyncAgent["Service"]["serve"],
) =>
  HttpRouter.add(
    "GET",
    FWAI_SYNC_AGENT_PATH,
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const session = yield* authenticate(request, "rpc").pipe(Effect.result);
      if (session._tag === "Failure") return HttpServerResponse.empty({ status: 401 });
      if (!REQUIRED_SCOPES.every((scope) => session.success.scopes.includes(scope))) {
        return HttpServerResponse.empty({ status: 403 });
      }
      const owner = yield* rejectCollaboratorSession(session.success).pipe(Effect.result);
      if (owner._tag === "Failure") return HttpServerResponse.empty({ status: 403 });
      const url = requestUrl(request);
      const query = Option.isSome(url) ? Object.fromEntries(url.value.searchParams) : {};
      delete query.wsTicket;
      delete query.dpop;
      const socket = yield* request.upgrade;
      yield* serve(socket, { sessionId: session.success.sessionId, query });
      return HttpServerResponse.empty();
    }),
  );

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const agent = yield* FwaiSyncAgent.FwaiSyncAgent;
    return makeRoute(auth.authenticateWebSocketUpgrade, agent.serve);
  }),
).pipe(Layer.provide(FwaiSyncAgent.layer));
