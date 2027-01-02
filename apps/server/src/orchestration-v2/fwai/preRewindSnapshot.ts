import { CheckpointRef, type CommandId } from "@t3tools/contracts";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";

import type * as CheckpointStore from "../../checkpointing/CheckpointStore.ts";

const SHARED_NAME = "pre-rewind";

/** Retries of one request share its first snapshot; another request takes its own. */
export const snapshotName = Effect.fnUntraced(function* (requestId: CommandId | undefined) {
  if (requestId === undefined) return SHARED_NAME;
  const crypto = yield* Digest.Digest;
  const digest = yield* crypto
    .digest(Digest.sha256, new TextEncoder().encode(requestId))
    .pipe(Effect.orDie);
  return `${SHARED_NAME}-${Hex.encode(digest).slice(0, 32)}`;
});

/**
 * The snapshot a rewind of one folder takes, or reuses when an earlier attempt at the same request
 * failed and left it as the only copy of how the folder was. Snapshots other failed rewinds left
 * are `older`: they stay until a rewind succeeds.
 */
export const choose = Effect.fn("CheckpointService.choosePreRewindSnapshot")(function* (
  checkpointStore: CheckpointStore.CheckpointStore["Service"],
  input: {
    readonly cwd: string;
    readonly requestRef: CheckpointRef;
    /** When the request was made. Tells whether an older server already began this rewind. */
    readonly requestedAt: DateTime.Utc | undefined;
  },
) {
  const { cwd, requestRef } = input;
  const sharedRef = CheckpointRef.make(
    `${requestRef.slice(0, requestRef.lastIndexOf("/"))}/${SHARED_NAME}`,
  );
  const leftovers = yield* checkpointStore.listCheckpointRefs({ cwd, prefix: sharedRef });
  const requestedAtSeconds =
    input.requestedAt === undefined
      ? Infinity
      : Math.floor(DateTime.toEpochMillis(input.requestedAt) / 1000);
  // Older servers gave every request the same ref. One taken since this request was made is its
  // own, from before the server was updated and replayed it.
  const preRewindRef = leftovers.some(
    (left) => left.checkpointRef === sharedRef && left.committedAtSeconds >= requestedAtSeconds,
  )
    ? sharedRef
    : requestRef;
  return {
    preRewindRef,
    kept: leftovers.some((left) => left.checkpointRef === preRewindRef),
    older: leftovers
      .filter((left) => left.checkpointRef !== preRewindRef)
      .map((left) => ({ cwd, checkpointRef: left.checkpointRef })),
  };
});
