// oxlint-disable effecttsgo/node-builtin-import -- Builds the cloud folder the settle RPC works on.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import {
  AuthFilesystemWriteScope,
  AuthSessionId,
  ThreadShareId,
  WS_METHODS,
  type AuthAccountPrincipal,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";

import { RPC_REQUIRED_SCOPES } from "../../auth/RpcAuthorization.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ThreadAccessPolicy from "../../threadShare/ThreadAccessPolicy.ts";
import * as FwaiSyncBarrier from "./FwaiSyncBarrier.ts";
import * as FwaiSyncSettle from "./FwaiSyncSettle.ts";
import { sha1Hex } from "./settle/atomicFile.ts";

const layerPolicy = ThreadAccessPolicy.layer.pipe(
  Layer.provide(Layer.merge(ProjectStore.layer, ProjectionStore.layer)),
  Layer.provide(Layer.merge(SqlitePersistence.layerMemory, NodeCrypto.layerDigest)),
);

const collaborator: AuthAccountPrincipal = {
  accountId: "user-bob",
  organization: { id: "org-1", role: "member", projectIds: ["prj-a"] },
  shareIds: [ThreadShareId.make("share:any")],
};
const owner: AuthAccountPrincipal = { accountId: "user-alice", organization: null };
const settleRead = { op: "read", bindingId: "bindingone", paths: ["a.txt"] } as const;

describe("fwai.sync.settle", () => {
  it.effect("refuses collaborators and needs the file system write scope", () =>
    Effect.gen(function* () {
      const policy = yield* ThreadAccessPolicy.ThreadAccessPolicy;
      const method = WS_METHODS.fwaiSyncSettle;
      assert.isTrue(
        Exit.isFailure(yield* Effect.exit(policy.authorizeCall(collaborator, method, settleRead))),
      );
      assert.isTrue(
        Exit.isSuccess(yield* Effect.exit(policy.authorizeCall(owner, method, settleRead))),
      );
      assert.strictEqual(RPC_REQUIRED_SCOPES[method], AuthFilesystemWriteScope);
    }).pipe(Effect.provide(layerPolicy)),
  );

  it.effect("answers only the session serving the binding, and swaps files in place", () =>
    Effect.gen(function* () {
      const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fwai-settle-rpc-"));
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
      );
      const folder = NodePath.join(dir, "app");
      NodeFS.mkdirSync(folder);
      NodeFS.writeFileSync(NodePath.join(folder, "a.txt"), "cloud\n");
      const barrier = yield* FwaiSyncBarrier.make;
      const serving = { sessionId: AuthSessionId.make("session-mac") };
      const other = { sessionId: AuthSessionId.make("session-other") };
      const _flushRequests = yield* barrier.connect(serving, {
        bindings: [{ bindingId: "bindingone", remotePath: folder, ignores: [] }],
      });
      const settle = yield* FwaiSyncSettle.make(NodePath.join(dir, "state")).pipe(
        Effect.provideService(FwaiSyncBarrier.FwaiSyncBarrier, barrier),
      );

      const refused = yield* Effect.flip(settle.settle(other, settleRead));
      assert.include(refused.message, "does not serve");

      const read = yield* settle.settle(serving, settleRead);
      assert.deepStrictEqual(read, {
        op: "read",
        files: [
          {
            path: "a.txt",
            digest: sha1Hex(Buffer.from("cloud\n")),
            content: Buffer.from("cloud\n").toString("base64"),
            executable: false,
          },
        ],
      });

      const stale = yield* settle.settle(serving, {
        op: "apply",
        bindingId: "bindingone",
        writes: [
          {
            path: "a.txt",
            expectedDigest: sha1Hex(Buffer.from("older\n")),
            content: Buffer.from("mac\n").toString("base64"),
            loser: "copy",
            device: "mac",
          },
        ],
      });
      assert.strictEqual(stale.op === "apply" && stale.results[0]!.applied, false);

      const applied = yield* settle.settle(serving, {
        op: "apply",
        bindingId: "bindingone",
        writes: [
          {
            path: "a.txt",
            expectedDigest: sha1Hex(Buffer.from("cloud\n")),
            content: Buffer.from("mac\n").toString("base64"),
            loser: "copy",
            device: "mac",
          },
          {
            path: "../escape.txt",
            expectedDigest: null,
            content: Buffer.from("x").toString("base64"),
            loser: "drop",
            device: "mac",
          },
        ],
      });
      assert.strictEqual(NodeFS.readFileSync(NodePath.join(folder, "a.txt"), "utf8"), "mac\n");
      assert.isFalse(NodeFS.existsSync(NodePath.join(dir, "escape.txt")));
      if (applied.op !== "apply") return assert.fail("not an apply answer");
      assert.isFalse(applied.results[1]!.applied);
      const copy = applied.results[0]!.copy!;
      assert.strictEqual(copy.side, "cloud");
      // The cloud's losing version is kept outside the folder, for the computer to restore.
      assert.deepStrictEqual(NodeFS.readdirSync(folder), ["a.txt"]);
      const kept = yield* settle.settle(serving, {
        op: "readCopy",
        bindingId: "bindingone",
        copyId: copy.id,
      });
      assert.deepStrictEqual(kept, {
        op: "readCopy",
        path: "a.txt",
        content: Buffer.from("cloud\n").toString("base64"),
        executable: false,
        files: [
          { path: "a.txt", content: Buffer.from("cloud\n").toString("base64"), executable: false },
        ],
      });
    }).pipe(Effect.provide(SqlitePersistence.layerMemory), Effect.scoped),
  );
});
