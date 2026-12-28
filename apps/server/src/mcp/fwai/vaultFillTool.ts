// fwai: `preview_act`'s type with a `secretRef`. Only the ref crosses to the browser host, which
// reads the value in this process and types it into a page on the ref's site; a fill refused
// before typing leaves the ref for a retry. Entries record the fill as a use.
import {
  OrchestratorMcpFailure,
  PreviewAutomationVaultFillError,
  type PreviewAutomationError,
  type PreviewAutomationOperation,
  type PreviewAutomationTypeInput,
  type PreviewTabId,
  type SecretRef,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as SecretRequests from "../../secrets/SecretRequests.ts";
import * as VaultService from "../../vault/VaultService.ts";
import * as McpInvocationContext from "../McpInvocationContext.ts";
import type * as PreviewAutomationBroker from "../PreviewAutomationBroker.ts";
import { unavailable } from "../threadAccess.ts";

type InvokeTargeted = <A extends object>(
  operation: PreviewAutomationOperation,
  input: { readonly tabId?: PreviewTabId | undefined; readonly [key: string]: unknown },
  timeoutMs?: number,
) => Effect.Effect<
  A,
  PreviewAutomationError,
  McpInvocationContext.McpInvocationContext | PreviewAutomationBroker.PreviewAutomationBroker
>;

export const fillVaultSecret = (invokeTargeted: InvokeTargeted) =>
  Effect.fn("PreviewToolkit.typeVaultSecret")(function* ({
    secretRef,
    text: _text,
    ...target
  }: PreviewAutomationTypeInput & { readonly secretRef: SecretRef }) {
    const scope = yield* McpInvocationContext.requireThreadMcpCapability("preview");
    const threadId = scope.thread.threadId;
    const records = yield* (yield* ThreadManagementService.ThreadManagementService)
      .getThreadRecords(threadId, ["runs"])
      .pipe(Effect.mapError(unavailable));
    const projectId = records.thread.projectId;
    const fill = yield* (yield* SecretRequests.SecretRequests)
      .fillTarget({ ref: secretRef, projectId })
      .pipe(
        Effect.mapError(
          (error) =>
            new OrchestratorMcpFailure({ code: "invalid_request", message: error.message }),
        ),
      );
    if (fill.site.type === "unconfirmed" || fill.site.type === "none") {
      const reason = fill.site.type === "none" ? "not_for_pages" : "site_not_confirmed";
      return yield* new PreviewAutomationVaultFillError({ threadId, reason });
    }
    const result = yield* invokeTargeted<object>(
      "typeVaultSecret",
      { ...target, secretRef, projectId },
      target.timeoutMs,
    );
    if (fill.entryId === undefined) return result;
    const accountId = records.runs.findLast(
      (run) => !ThreadManagementService.isTerminalRunStatus(run.status),
    )?.actingAccountId;
    yield* (yield* VaultService.VaultService)
      .recordUse(fill.entryId, {
        at: DateTime.formatIso(yield* DateTime.now),
        threadId,
        delivery: "form_fill",
        ...(accountId === undefined ? {} : { accountId }),
      })
      .pipe(
        Effect.catch((error) =>
          Effect.logWarning("Could not record a vault form fill", { errorTag: error._tag }),
        ),
      );
    return result;
  });
