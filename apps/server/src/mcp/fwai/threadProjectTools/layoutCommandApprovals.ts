// fwai: approving or revoking a project's worktree layout command for the owner's agent,
// as the project settings do. An approval lets the server run that text when a worktree is made
// or removed; only a full-access caller reaches this, which runs any command already.
import type { ProjectId, WorktreeLayoutCommandKind } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as LayoutCommandApprovalWrites from "../../../workspace/LayoutCommandApprovalWrites.ts";

export const dependencies = [LayoutCommandApprovalWrites.LayoutCommandApprovalWrites] as const;

/** `command` is the text the agent read; null revokes. */
export const setApproval = (input: {
  readonly projectId: ProjectId;
  readonly kind: WorktreeLayoutCommandKind;
  readonly command: string | null;
}) =>
  LayoutCommandApprovalWrites.LayoutCommandApprovalWrites.pipe(
    Effect.flatMap((writes) => writes.set(input)),
  );

/** The store `setApproval` writes, for tests that run the tool on a real database. */
export const layerStore = LayoutCommandApprovalWrites.layer;

/** For tests that register the tool but never approve. */
export const layerUnused = Layer.mock(LayoutCommandApprovalWrites.LayoutCommandApprovalWrites)({});
