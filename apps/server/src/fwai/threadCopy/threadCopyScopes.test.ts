import { describe, expect, it } from "@effect/vitest";
import {
  type AuthEnvironmentScope,
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSourceControlWriteScope,
  EnvironmentId,
  mcpClientScopes,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  WS_METHODS,
  WsRpcGroup,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as RpcTest from "effect/rpc/RpcTest";

import * as RpcAuthorization from "../../auth/RpcAuthorization.ts";

// Copying code reads the checkout (untracked files included) and makes a worktree and branch on
// the target: an operate-only session, such as an agent's `full-access` grant, copies only the
// conversation.

const tested = [
  WS_METHODS.threadCopyExport,
  WS_METHODS.threadCopyImport,
  WS_METHODS.threadCopyPrepareUpload,
] as const;
const group = WsRpcGroup.omit(
  ...[...WsRpcGroup.requests.keys()].filter(
    (
      tag,
    ): tag is Exclude<keyof typeof RpcAuthorization.RPC_REQUIRED_SCOPES, (typeof tested)[number]> =>
      !(tested as ReadonlyArray<string>).includes(tag),
  ),
);

const handlers = Layer.mergeAll(
  group.toLayerHandler(WS_METHODS.threadCopyExport, (input) =>
    Effect.succeed({
      source: { environmentId: EnvironmentId.make("environment:laptop"), threadId: input.threadId },
      title: "Flaky login test",
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      runtimeMode: "full-access" as const,
      interactionMode: "default" as const,
      messages: [],
    }),
  ),
  group.toLayerHandler(WS_METHODS.threadCopyImport, () =>
    Effect.succeed({ threadId: ThreadId.make("thread:copy") }),
  ),
  group.toLayerHandler(WS_METHODS.threadCopyPrepareUpload, () =>
    Effect.succeed({
      attachmentId: "pending-upload",
      relativeUrl: "/api/attachments/upload/token",
      expiresAt: 0,
    }),
  ),
);

const clientWith = (scopes: ReadonlyArray<AuthEnvironmentScope>) =>
  RpcTest.makeClient(group).pipe(
    Effect.provide(Layer.merge(handlers, RpcAuthorization.layer(scopes))),
  );

const importInput = {
  source: {
    environmentId: EnvironmentId.make("environment:laptop"),
    threadId: ThreadId.make("thread:laptop"),
  },
  copyId: "copy-1",
  projectId: ProjectId.make("project:box"),
  title: "Flaky login test",
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
  runtimeMode: "full-access" as const,
  interactionMode: "default" as const,
  messages: [],
};
const bundle = {
  attachmentId: "pending-upload",
  bundleId: "0123456789abcdef0123456789abcdef",
  branch: null,
  tip: "a".repeat(40),
  snapshot: "b".repeat(40),
  repositoryKey: "github.com/acme/app",
};

const operateOnly = [AuthOrchestrationReadScope, AuthOrchestrationOperateScope];

describe("thread copy scopes", () => {
  it("leaves agent grants without file system scopes", () => {
    for (const access of ["approval-required", "auto", "full-access"] as const) {
      expect(mcpClientScopes(access)).toContain(AuthOrchestrationOperateScope);
      expect(mcpClientScopes(access)).not.toContain(AuthFilesystemReadScope);
    }
  });

  it.effect("exports code only to a session that may read the file system", () =>
    Effect.gen(function* () {
      const operator = yield* clientWith(operateOnly);
      yield* operator[WS_METHODS.threadCopyExport]({
        threadId: ThreadId.make("thread:laptop"),
        withCode: false,
      });
      expect(
        yield* operator[WS_METHODS.threadCopyExport]({
          threadId: ThreadId.make("thread:laptop"),
          withCode: true,
        }).pipe(Effect.flip),
      ).toMatchObject({
        _tag: "EnvironmentAuthorizationError",
        requiredPermission: AuthFilesystemReadScope,
      });

      const reader = yield* clientWith([...operateOnly, AuthFilesystemReadScope]);
      yield* reader[WS_METHODS.threadCopyExport]({
        threadId: ThreadId.make("thread:laptop"),
        withCode: true,
      });
    }).pipe(Effect.scoped),
  );

  it.effect("imports code and prepares its upload only with file system and git writes", () =>
    Effect.gen(function* () {
      const operator = yield* clientWith(operateOnly);
      yield* operator[WS_METHODS.threadCopyImport](importInput);
      expect(
        yield* operator[WS_METHODS.threadCopyImport]({ ...importInput, bundle }).pipe(Effect.flip),
      ).toMatchObject({ _tag: "EnvironmentAuthorizationError" });
      expect(
        yield* operator[WS_METHODS.threadCopyPrepareUpload]({
          copyId: "copy-1",
          sizeBytes: 10,
        }).pipe(Effect.flip),
      ).toMatchObject({ _tag: "EnvironmentAuthorizationError" });

      for (const missing of [AuthFilesystemWriteScope, AuthSourceControlWriteScope]) {
        const partial = yield* clientWith(
          [...operateOnly, AuthFilesystemWriteScope, AuthSourceControlWriteScope].filter(
            (scope) => scope !== missing,
          ),
        );
        expect(
          yield* partial[WS_METHODS.threadCopyImport]({ ...importInput, bundle }).pipe(Effect.flip),
        ).toMatchObject({
          _tag: "EnvironmentAuthorizationError",
          requiredPermission: missing,
        });
      }

      const writer = yield* clientWith([
        ...operateOnly,
        AuthFilesystemWriteScope,
        AuthSourceControlWriteScope,
      ]);
      yield* writer[WS_METHODS.threadCopyPrepareUpload]({ copyId: "copy-1", sizeBytes: 10 });
      expect(
        (yield* writer[WS_METHODS.threadCopyImport]({ ...importInput, bundle })).threadId,
      ).toBe("thread:copy");
    }).pipe(Effect.scoped),
  );
});
