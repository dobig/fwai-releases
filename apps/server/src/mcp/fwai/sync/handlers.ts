import { AuthSessionId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as FwaiSyncControl from "../../../fwai/sync/FwaiSyncControl.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { readCaller } from "../../threadAccess.ts";
import { FwaiSyncToolkit } from "./tools.ts";

/** The owner, as the notification center sees a caller; other accounts' runs never get here. */
const owner = Effect.map(
  McpInvocationContext.McpInvocationContext,
  (scope): FwaiSyncControl.SyncCaller => ({
    sessionId: AuthSessionId.make(`mcp:${scope.requestNamespace}`),
    environmentId: scope.environmentId,
  }),
);

/** `reads` checks no caller: a read needs a live thread with orchestration, as writes do. */
const ownerReading = readCaller().pipe(Effect.andThen(owner));

const handlers = {
  fwai_sync_status: McpToolAccess.reads((input) =>
    Effect.flatMap(ownerReading, (caller) => FwaiSyncControl.status(caller, input)),
  ),
  fwai_sync_manage: McpToolAccess.writesEnvironment((input) =>
    Effect.flatMap(owner, (caller) => FwaiSyncControl.manage(caller, input)),
  ),
  fwai_sync_snapshots: McpToolAccess.either(
    (input) => input.action === "list" || input.action === "file_versions",
    McpToolAccess.reads((input) =>
      readCaller().pipe(Effect.andThen(FwaiSyncControl.snapshots(input))),
    ),
    McpToolAccess.writesEnvironment((input) => FwaiSyncControl.snapshots(input)),
  ),
} satisfies McpToolAccess.Handlers<typeof FwaiSyncToolkit.tools>;

export const layer = McpToolAccess.toLayer(FwaiSyncToolkit, handlers);
