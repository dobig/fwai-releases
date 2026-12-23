import type { FwaiVaultPendingApproval } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";

/**
 * The uses of the owner's vault entries that other accounts' runs are waiting on, as the cards in
 * their threads show them; answered with `SecretRequests.answerVaultApproval`.
 */
export const pendingApprovals = Effect.fn("VaultApprovals.pending")(function* () {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  // A run waiting on a card keeps its thread unsettled.
  const snapshot = yield* threads.getShellSnapshot({ unsettledOnly: true });
  const approvals: Array<FwaiVaultPendingApproval> = [];
  for (const shell of snapshot.threads) {
    // Every card, not the shell's one pending request: a permission prompt or a second card
    // would hide the vault approval behind it.
    const records = yield* threads.getThreadRecords(shell.id, ["runs", "turnItems"], {
      turnItemTypes: ["secret_request"],
      messageRoles: [],
    });
    for (const item of records.turnItems) {
      if (item.type !== "secret_request" || item.secretStatus !== "pending") continue;
      const vault = item.vault;
      if (vault?.requestedByAccountId === undefined) continue;
      const run = records.runs.find((candidate) => candidate.id === item.runId);
      if (run === undefined || ThreadManagementService.isTerminalRunStatus(run.status)) continue;
      approvals.push({
        threadId: shell.id,
        requestId: item.id,
        entryId: vault.entryId,
        entryName: vault.entryName,
        requestedByAccountId: vault.requestedByAccountId,
        requestedAt: DateTime.formatIso(item.startedAt ?? item.updatedAt),
      });
    }
  }
  return approvals;
});
