import {
  type AuthAccountPrincipal,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  EnvironmentAuthorizationError,
  WS_METHODS,
  WsRpcGroup,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as RpcTest from "effect/rpc/RpcTest";

import * as RpcAuthorization from "../../auth/RpcAuthorization.ts";
import { RPC_REQUIRED_SCOPES } from "../../auth/RpcAuthorization.ts";
import * as ThreadAccessPolicy from "../../threadShare/ThreadAccessPolicy.ts";
import * as FwaiCallAuthorization from "./FwaiCallAuthorization.ts";

const group = WsRpcGroup.omit(
  ...[...WsRpcGroup.requests.keys()].filter(
    (tag): tag is Exclude<keyof typeof RPC_REQUIRED_SCOPES, typeof WS_METHODS.serverProbe> =>
      tag !== WS_METHODS.serverProbe,
  ),
);

const collaborator: AuthAccountPrincipal = {
  accountId: "account-collaborator",
  organization: null,
  shareIds: [],
};

const setup = (options: { readonly scopes: ReadonlyArray<string>; readonly allow: boolean }) => {
  const log: Array<string> = [];
  const policy = Layer.mock(ThreadAccessPolicy.ThreadAccessPolicy)({
    authorizeCall: (principal, method) =>
      Effect.sync(() => log.push(`policy:${principal?.accountId}:${method}`)).pipe(
        Effect.andThen(
          options.allow
            ? Effect.void
            : Effect.fail(
                new EnvironmentAuthorizationError({
                  message: "not shared",
                  requiredScope: AuthOrchestrationOperateScope,
                }),
              ),
        ),
      ),
  });
  const layer = Layer.mergeAll(
    group.toLayerHandler(WS_METHODS.serverProbe, () =>
      Effect.sync(() => log.push("handler")).pipe(Effect.as({})),
    ),
    RpcAuthorization.layer(options.scopes as never, (method) =>
      Effect.sync(() => log.push(`authorized:${method}`)),
    ),
  );
  return { log, layer, policy };
};

describe("FwaiCallAuthorization", () => {
  it.effect("checks the thread access policy after the scope check, before the handler", () =>
    Effect.gen(function* () {
      const { log, layer, policy } = setup({ scopes: [AuthOrchestrationReadScope], allow: true });
      // Same order as ws.ts: the session's authorization wraps the scope layer.
      const client = yield* RpcTest.makeClient(group).pipe(
        Effect.provide(layer),
        FwaiCallAuthorization.provide(collaborator),
        Effect.provide(policy),
      );
      expect(yield* client[WS_METHODS.serverProbe]({})).toEqual({});
      expect(log).toEqual([
        `policy:account-collaborator:${WS_METHODS.serverProbe}`,
        "handler",
        `authorized:${WS_METHODS.serverProbe}`,
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("refuses a call the policy rejects without running the handler", () =>
    Effect.gen(function* () {
      const { log, layer, policy } = setup({ scopes: [AuthOrchestrationReadScope], allow: false });
      // Same order as ws.ts: the session's authorization wraps the scope layer.
      const client = yield* RpcTest.makeClient(group).pipe(
        Effect.provide(layer),
        FwaiCallAuthorization.provide(collaborator),
        Effect.provide(policy),
      );
      expect(yield* client[WS_METHODS.serverProbe]({}).pipe(Effect.flip)).toMatchObject({
        _tag: "EnvironmentAuthorizationError",
        message: "not shared",
      });
      expect(log).toEqual([`policy:account-collaborator:${WS_METHODS.serverProbe}`]);
    }).pipe(Effect.scoped),
  );

  it.effect("does not consult the policy when the scope check fails", () =>
    Effect.gen(function* () {
      const { log, layer, policy } = setup({ scopes: [], allow: true });
      // Same order as ws.ts: the session's authorization wraps the scope layer.
      const client = yield* RpcTest.makeClient(group).pipe(
        Effect.provide(layer),
        FwaiCallAuthorization.provide(collaborator),
        Effect.provide(policy),
      );
      expect(yield* client[WS_METHODS.serverProbe]({}).pipe(Effect.flip)).toMatchObject({
        _tag: "EnvironmentAuthorizationError",
        requiredPermission: AuthOrchestrationReadScope,
      });
      expect(log).toEqual([]);
    }).pipe(Effect.scoped),
  );
});
