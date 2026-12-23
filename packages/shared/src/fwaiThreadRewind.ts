// fwai: which checkpoint a thread's Rewind returns to, shared by the client's Rewind and the
// `fwai_thread_rollback` MCP tool so both pick the same turn and allow the same restores.
import type {
  CheckpointScopeId,
  OrchestrationV2Checkpoint,
  OrchestrationV2CheckpointScope,
} from "@t3tools/contracts";

type RewindProjection = {
  readonly checkpoints: ReadonlyArray<OrchestrationV2Checkpoint>;
  readonly checkpointScopes: ReadonlyArray<
    Pick<OrchestrationV2CheckpointScope, "id" | "repositoryPath">
  >;
};

const repositoryScopeIds = (projection: RewindProjection): ReadonlySet<CheckpointScopeId> =>
  new Set(
    projection.checkpointScopes.flatMap((scope) =>
      typeof scope.repositoryPath === "string" ? [scope.id] : [],
    ),
  );

/** The turn a checkpoint returns to; repository scopes and stale checkpoints are never targets. */
const rewindTurn = (
  checkpoint: OrchestrationV2Checkpoint,
  repositories: ReadonlySet<CheckpointScopeId>,
): number | undefined => {
  if (repositories.has(checkpoint.scopeId) || checkpoint.status === "stale") return undefined;
  if (checkpoint.appRunOrdinal !== null) return checkpoint.appRunOrdinal;
  return checkpoint.ordinalWithinScope === 0 || checkpoint.conversationOnly === true
    ? checkpoint.ordinalWithinScope
    : undefined;
};

/** The checkpoint a rewind to `turnCount` uses: the latest one for that turn. */
export const findRewindCheckpoint = (
  projection: RewindProjection | null | undefined,
  turnCount: number | undefined,
): OrchestrationV2Checkpoint | undefined => {
  if (projection == null || turnCount === undefined) return undefined;
  const repositories = repositoryScopeIds(projection);
  return projection.checkpoints.findLast(
    (checkpoint) => rewindTurn(checkpoint, repositories) === turnCount,
  );
};

/** Every turn a rewind can return to, oldest first, each with the checkpoint it would use. */
export const rewindTargets = (
  projection: RewindProjection,
): ReadonlyArray<{
  readonly turnCount: number;
  readonly checkpoint: OrchestrationV2Checkpoint;
}> => {
  const repositories = repositoryScopeIds(projection);
  const byTurn = new Map<number, OrchestrationV2Checkpoint>();
  for (const checkpoint of projection.checkpoints) {
    const turn = rewindTurn(checkpoint, repositories);
    if (turn !== undefined) byTurn.set(turn, checkpoint);
  }
  return [...byTurn]
    .sort(([left], [right]) => left - right)
    .map(([turnCount, checkpoint]) => ({ turnCount, checkpoint }));
};

/** Whether files can come back; a missing or failed snapshot rewinds the conversation only. */
export const rewindRestoresFiles = (checkpoint: OrchestrationV2Checkpoint): boolean =>
  checkpoint.status === "ready" && checkpoint.conversationOnly !== true;
