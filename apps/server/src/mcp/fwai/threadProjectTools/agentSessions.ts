// fwai: `fwai_agent_sessions`: other coding CLIs' sessions on this machine, found and imported as
// threads by the scanner and importer the UI's import uses.
import {
  AgentSessionImportResult,
  AgentSessionScanResult,
  McpAgentSessionsInput,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as AgentSessionImporter from "../../../project/AgentSessionImporter.ts";
import * as AgentSessionScanner from "../../../project/AgentSessionScanner.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { readCaller } from "../../threadAccess.ts";
import { required } from "./required.ts";

const AgentSessionsTool = Tool.make("fwai_agent_sessions", {
  description:
    "Conversations other coding CLIs (Claude Code, Codex, ...) left on this machine, imported as threads. scan: folders with sessions, each with its `projectId` when a project has that folder and `alreadyImported`. import: a project's recent sessions as new threads (`projectId`; register a folder first with t3_project_create). Imported threads are ordinary threads.",
  parameters: McpAgentSessionsInput,
  success: Schema.Struct({
    candidates: Schema.optional(AgentSessionScanResult.fields.candidates),
    scannedAt: Schema.optional(AgentSessionScanResult.fields.scannedAt),
    truncated: AgentSessionScanResult.fields.truncated,
    importedCount: Schema.optional(AgentSessionImportResult.fields.importedCount),
    skippedCount: Schema.optional(AgentSessionImportResult.fields.skippedCount),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    AgentSessionScanner.AgentSessionScanner,
    AgentSessionImporter.AgentSessionImporter,
  ],
})
  .annotate(Tool.Title, "Import other CLIs' sessions")
  .annotate(Tool.Destructive, false);

export const AgentSessionsToolkit = Toolkit.make(AgentSessionsTool);

const failed = (error: { readonly message: string }) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message: error.message });

export const layer = McpToolAccess.toLayer(AgentSessionsToolkit, {
  fwai_agent_sessions: McpToolAccess.either(
    (input) => input.action === "scan",
    McpToolAccess.reads(() =>
      Effect.gen(function* () {
        yield* readCaller();
        const scanner = yield* AgentSessionScanner.AgentSessionScanner;
        return yield* scanner.scan.pipe(Effect.mapError(failed));
      }),
    ),
    McpToolAccess.writesEnvironment((input) =>
      Effect.gen(function* () {
        const importer = yield* AgentSessionImporter.AgentSessionImporter;
        return yield* importer
          .importRecentAgentThreads({ projectId: yield* required(input, "projectId") })
          .pipe(Effect.mapError(failed));
      }),
    ),
  ),
});
