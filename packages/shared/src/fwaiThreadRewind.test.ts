import {
  CheckpointId,
  CheckpointScopeId,
  RunId,
  type OrchestrationV2Checkpoint,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { findRewindCheckpoint, rewindRestoresFiles, rewindTargets } from "./fwaiThreadRewind.ts";

const main = CheckpointScopeId.make("scope:main");
const repo = CheckpointScopeId.make("scope:repo");

const checkpoint = (
  id: string,
  patch: Partial<OrchestrationV2Checkpoint>,
): OrchestrationV2Checkpoint =>
  ({
    id: CheckpointId.make(id),
    scopeId: main,
    runId: RunId.make(`run:${id}`),
    appRunOrdinal: null,
    ordinalWithinScope: 0,
    status: "ready",
    files: [],
    capturedAt: DateTime.makeUnsafe(0),
    ...patch,
  }) as OrchestrationV2Checkpoint;

describe("fwaiThreadRewind", () => {
  const projection = {
    checkpointScopes: [
      { id: main, repositoryPath: null },
      { id: repo, repositoryPath: "/work/repo" },
    ],
    checkpoints: [
      checkpoint("start", {}),
      checkpoint("turn-1", { appRunOrdinal: 1, ordinalWithinScope: 1 }),
      checkpoint("turn-2-failed", { appRunOrdinal: 2, ordinalWithinScope: 2, status: "error" }),
      checkpoint("turn-3-stale", { appRunOrdinal: 3, ordinalWithinScope: 3, status: "stale" }),
      checkpoint("repo-1", { appRunOrdinal: 1, scopeId: repo }),
      checkpoint("turn-1-again", { appRunOrdinal: 1, ordinalWithinScope: 4 }),
    ],
  } as unknown as Parameters<typeof rewindTargets>[0];

  it("picks the latest checkpoint of the thread's own timeline for a turn", () => {
    expect(findRewindCheckpoint(projection, 1)?.id).toBe("turn-1-again");
    expect(findRewindCheckpoint(projection, 0)?.id).toBe("start");
    expect(findRewindCheckpoint(projection, 3)).toBeUndefined();
    expect(findRewindCheckpoint(null, 1)).toBeUndefined();
  });

  it("matches an unnumbered checkpoint by its scope ordinal only when it keeps the conversation", () => {
    const unnumbered = {
      checkpointScopes: [{ id: main, repositoryPath: null }],
      checkpoints: [
        checkpoint("kept", { ordinalWithinScope: 2, conversationOnly: true }),
        checkpoint("not-a-turn", { ordinalWithinScope: 3 }),
      ],
    } as unknown as Parameters<typeof rewindTargets>[0];
    expect(findRewindCheckpoint(unnumbered, 2)?.id).toBe("kept");
    expect(findRewindCheckpoint(unnumbered, 3)).toBeUndefined();
  });

  it("restores files only from a ready snapshot that kept them", () => {
    expect(rewindRestoresFiles(checkpoint("ready", {}))).toBe(true);
    expect(rewindRestoresFiles(checkpoint("missing", { status: "missing" }))).toBe(false);
    expect(rewindRestoresFiles(checkpoint("failed", { status: "error" }))).toBe(false);
    expect(rewindRestoresFiles(checkpoint("talk", { conversationOnly: true }))).toBe(false);
  });

  it("lists every turn, a failed snapshot as conversation only", () => {
    const targets = rewindTargets(projection).map(({ turnCount, checkpoint }) => [
      turnCount,
      checkpoint.id,
      rewindRestoresFiles(checkpoint),
    ]);
    expect(targets).toEqual([
      [0, "start", true],
      [1, "turn-1-again", true],
      [2, "turn-2-failed", false],
    ]);
  });
});
