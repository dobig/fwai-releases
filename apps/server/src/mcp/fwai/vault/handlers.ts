import {
  type FwaiVaultToolInput,
  type OrchestratorMcpFailure,
  VaultError,
  type VaultSyncError,
  type VaultSyncStatus,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as SecretRequests from "../../../secrets/SecretRequests.ts";
import * as VaultApprovals from "../../../vault/VaultApprovals.ts";
import * as VaultEntrySync from "../../../vault/sync/VaultEntrySync.ts";
import * as VaultSyncKeys from "../../../vault/sync/VaultSyncKeys.ts";
import { withUploadState } from "../../../vault/sync/vaultSyncStatus.ts";
import * as VaultService from "../../../vault/VaultService.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { type Caller, unavailable } from "../../threadAccess.ts";
import { checkSecretInput, failed, invalid, resolveSecretInput } from "../secretInput.ts";
import { VaultToolkit } from "./tools.ts";

const READ_ACTIONS: ReadonlySet<FwaiVaultToolInput["action"]> = new Set([
  "list",
  "sync_status",
  "approvals",
]);

const vaultFailure = (error: VaultError) =>
  error.reason === "store_failed" ? failed(error.message) : invalid(error.message);

const syncFailure = (error: VaultSyncError) =>
  error.reason === "not_linked" || error.reason === "not_joined"
    ? invalid(error.message)
    : failed(error.message);

const requireId = (input: FwaiVaultToolInput) =>
  input.id === undefined
    ? Effect.fail(invalid(`\`${input.action}\` needs the entry's \`id\` from \`list\`.`))
    : Effect.succeed(input.id);

const syncStatus = Effect.fn("FwaiVaultTool.syncStatus")(function* <E>(
  status: (keys: VaultSyncKeys.VaultSyncKeys["Service"]) => Effect.Effect<VaultSyncStatus, E>,
) {
  const keys = yield* VaultSyncKeys.VaultSyncKeys;
  const entrySync = yield* VaultEntrySync.VaultEntrySync;
  return { sync: yield* withUploadState(entrySync, status(keys)) };
});

const read = Effect.fn("FwaiVaultTool.read")(function* (input: FwaiVaultToolInput) {
  switch (input.action) {
    case "sync_status":
      return yield* syncStatus((keys) => keys.status().pipe(Effect.mapError(syncFailure)));
    case "approvals":
      return {
        approvals: yield* VaultApprovals.pendingApprovals().pipe(Effect.mapError(unavailable)),
      };
    default: {
      const vault = yield* VaultService.VaultService;
      return yield* vault.list().pipe(Effect.mapError(vaultFailure));
    }
  }
});

const write = Effect.fn("FwaiVaultTool.write")(function* <R>(
  input: FwaiVaultToolInput,
  check: Effect.Effect<Caller, OrchestratorMcpFailure, R>,
) {
  const projectId = (yield* check).caller?.projectId;
  const vault = yield* VaultService.VaultService;
  switch (input.action) {
    case "create": {
      const entry = input.entry;
      if (entry?.name === undefined || entry.kind === undefined || entry.value === undefined) {
        return yield* invalid("`create` needs `entry` with `name`, `kind` and `value`.");
      }
      yield* checkSecretInput(entry.value, projectId);
      const scope = entry.scope ?? "global";
      // Refused before a one-use ref is spent on a value the vault would refuse.
      yield* vault.checkWrite({ name: entry.name, scope }).pipe(Effect.mapError(vaultFailure));
      const value = yield* resolveSecretInput(entry.value, projectId);
      const created = yield* vault
        .create({
          name: entry.name,
          kind: entry.kind,
          ...(entry.username === undefined || entry.username === null
            ? {}
            : { username: entry.username }),
          domains: entry.domains ?? [],
          scope,
          value,
        })
        .pipe(Effect.mapError(vaultFailure));
      return { entry: created };
    }
    case "update": {
      const id = yield* requireId(input);
      const { value: secret, ...fields } = input.entry ?? {};
      if (secret === undefined && Object.keys(fields).length === 0) {
        return yield* invalid("`update` needs `entry` with the fields to change.");
      }
      yield* checkSecretInput(secret, projectId);
      // Refused before a one-use ref is spent on an entry that is gone or a name in use.
      yield* vault
        .checkWrite({ id, name: fields.name, scope: fields.scope })
        .pipe(Effect.mapError(vaultFailure));
      const value = secret === undefined ? undefined : yield* resolveSecretInput(secret, projectId);
      const updated = yield* vault
        .update({ id, ...fields, ...(value === undefined ? {} : { value }) })
        .pipe(Effect.mapError(vaultFailure));
      return { entry: updated };
    }
    case "delete": {
      const id = yield* requireId(input);
      yield* vault.delete(id).pipe(Effect.mapError(vaultFailure));
      return { deleted: id };
    }
    case "restore_previous": {
      const id = yield* requireId(input);
      const entrySync = yield* VaultEntrySync.VaultEntrySync;
      return {
        entry: yield* entrySync.usePreviousVersion(id).pipe(Effect.mapError(vaultFailure)),
      };
    }
    case "sync_join":
      return yield* syncStatus((keys) => keys.join().pipe(Effect.mapError(syncFailure)));
    case "sync_leave":
      return yield* syncStatus((keys) => keys.leave().pipe(Effect.mapError(syncFailure)));
    case "sync_turn_off":
      return yield* syncStatus((keys) => keys.turnOff().pipe(Effect.mapError(syncFailure)));
    case "sync_rotate":
      return yield* syncStatus((keys) => keys.rotate().pipe(Effect.mapError(syncFailure)));
    case "sync_revoke": {
      const environmentId = input.syncEnvironmentId;
      if (environmentId === undefined) {
        return yield* invalid("`sync_revoke` needs `syncEnvironmentId` from `sync_status`.");
      }
      return yield* syncStatus((keys) =>
        keys.revoke(environmentId).pipe(Effect.mapError(syncFailure)),
      );
    }
    case "answer_approval": {
      const { threadId, requestId, decision } = input;
      if (threadId === undefined || requestId === undefined || decision === undefined) {
        return yield* invalid(
          "`answer_approval` needs `threadId` and `requestId` from `approvals`, and `decision`.",
        );
      }
      const secretRequests = yield* SecretRequests.SecretRequests;
      yield* secretRequests
        .answerVaultApproval({ threadId, turnItemId: requestId, decision })
        .pipe(Effect.mapError((error) => invalid(error.message)));
      return { answered: decision };
    }
    default:
      return yield* invalid(`Unknown action \`${input.action}\`.`);
  }
});

export const layer = McpToolAccess.toLayer(VaultToolkit, {
  // Every action reaches the owner's whole vault, never only this thread's.
  fwai_vault: McpToolAccess.either(
    (input) => READ_ACTIONS.has(input.action),
    McpToolAccess.reads(read),
    McpToolAccess.writesEnvironment(write),
  ),
});
