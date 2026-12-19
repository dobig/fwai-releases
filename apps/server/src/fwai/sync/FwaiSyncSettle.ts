// fwai: the cloud's half of settling a sync conflict. The local server holding a binding
// reads the cloud's versions of conflicting files and writes the winner over them in one rename,
// so the folder never shows a file missing. Losing cloud versions are kept in the server's state
// directory for 7 days. Only the session serving the binding (its local server's link) may call.
import {
  type FwaiSyncSettleInput,
  type FwaiSyncSettleResult,
  FwaiSyncRpcError,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../../config.ts";
import * as FwaiSyncBarrier from "./FwaiSyncBarrier.ts";
import { makeConflictCopyStore } from "./settle/conflictCopies.ts";
import { applyWrites, readSide } from "./settle/sideSettle.ts";

export class FwaiSyncSettle extends Context.Service<
  FwaiSyncSettle,
  {
    readonly settle: (
      caller: FwaiSyncBarrier.FwaiSyncCaller,
      input: FwaiSyncSettleInput,
    ) => Effect.Effect<FwaiSyncSettleResult, FwaiSyncRpcError>;
  }
>()("t3/fwai/sync/FwaiSyncSettle") {}

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

export const make = Effect.fn("FwaiSyncSettle.make")(function* (copiesDir: string) {
  const barrier = yield* FwaiSyncBarrier.FwaiSyncBarrier;
  const copies = makeConflictCopyStore(copiesDir);
  // Pruned at start and on each settlement: copies only appear through settlements.
  const prune = Effect.sync(() => copies.prune()).pipe(
    Effect.ignoreCause({ log: true, message: "pruning cloud sync conflict copies failed" }),
  );
  yield* prune;

  const settle: FwaiSyncSettle["Service"]["settle"] = Effect.fn("FwaiSyncSettle.settle")(
    function* (caller, input) {
      const registration = yield* barrier.servedBy(caller, input.bindingId);
      if (registration === null) {
        return yield* new FwaiSyncRpcError({
          message: "This session does not serve that sync binding.",
        });
      }
      const root = registration.remotePath;
      const context = {
        side: "cloud" as const,
        root,
        bindingId: input.bindingId,
        copies,
        // oxlint-disable-next-line effecttsgo/global-date -- the settle helpers are plain Node code.
        now: () => new Date(),
      };
      const attempt = <A>(run: () => A | Promise<A>) =>
        Effect.tryPromise({
          try: async () => run(),
          catch: (error) => new FwaiSyncRpcError({ message: errorMessage(error) }),
        });
      switch (input.op) {
        case "read":
          return {
            op: "read" as const,
            files: yield* attempt(() => readSide(root, input.paths)),
          };
        case "apply": {
          // In order: a group's losers are copied before any of its files changes.
          const results = yield* attempt(() =>
            applyWrites(
              context,
              input.writes.map((write) => ({
                path: write.path,
                expectedDigest: write.expectedDigest,
                content: write.content === null ? null : Buffer.from(write.content, "base64"),
                executable: write.executable,
                loser: write.loser,
                device: write.device,
                copyGroup: write.copyGroup,
                removeTree: write.removeTree,
              })),
            ),
          );
          yield* prune;
          return { op: "apply" as const, results };
        }
        case "readCopy": {
          const copy = copies.read(input.bindingId, input.copyId);
          if (copy === null) {
            return yield* new FwaiSyncRpcError({
              message: "That copy is gone (copies are kept for 7 days).",
            });
          }
          const first = copy.files[0]!;
          return {
            op: "readCopy" as const,
            path: first.path,
            content: (first.bytes ?? Buffer.alloc(0)).toString("base64"),
            executable: first.executable,
            files: copy.files.map((file) => ({
              path: file.path,
              content: file.bytes === null ? null : file.bytes.toString("base64"),
              executable: file.executable,
            })),
          };
        }
      }
    },
  );
  return FwaiSyncSettle.of({ settle });
});

export const layer = Layer.effect(
  FwaiSyncSettle,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const path = yield* Path.Path;
    return yield* make(path.join(config.stateDir, "fwai-sync-conflict-copies"));
  }),
);
