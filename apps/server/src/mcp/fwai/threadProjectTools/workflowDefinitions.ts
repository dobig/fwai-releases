// fwai: `fwai_workflow_definitions`: the files that define this server's workflows, read and
// changed through WorkflowDefinitions as the Workflows settings do.
// `t3_workflow` drives runs; this one changes what they run.
import {
  McpWorkflowDefinitionsInput,
  McpWorkflowDefinitionsResult,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { Tool, Toolkit } from "effect/ai";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as WorkflowRuntime from "../../../workflows/WorkflowRuntime.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { readCaller } from "../../threadAccess.ts";
import { required } from "./required.ts";

const WorkflowDefinitionsTool = Tool.make("fwai_workflow_definitions", {
  description:
    "The files that define this server's workflows (code it runs for the whole environment). read: each file's workflows and problems; with `name`, its source too. save: `name`, `source`; checked first, written only without problems, then runs from now on. delete: `name`, refused while runs need it. Runs: t3_workflow.",
  parameters: McpWorkflowDefinitionsInput,
  success: McpWorkflowDefinitionsResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    WorkflowRuntime.WorkflowDefinitions,
  ],
})
  .annotate(Tool.Title, "Workflow definitions")
  .annotate(Tool.Destructive, true);

export const WorkflowDefinitionsToolkit = Toolkit.make(WorkflowDefinitionsTool);

export const layer = McpToolAccess.toLayer(WorkflowDefinitionsToolkit, {
  fwai_workflow_definitions: McpToolAccess.either(
    (input) => input.action === "read",
    McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        yield* readCaller();
        const definitions = yield* WorkflowRuntime.WorkflowDefinitions;
        const { files, revision: _revision, ...folder } = yield* definitions.read;
        if (input.name !== undefined && !files.some((file) => file.name === input.name))
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: `No definition file is named "${input.name}".`,
          });
        return {
          ...folder,
          files: files.map(({ source, ...file }) =>
            file.name === input.name ? { ...file, source } : file,
          ),
        };
      }),
    ),
    McpToolAccess.writesOwnerWork("change workflow definitions", (input) =>
      Effect.gen(function* () {
        const definitions = yield* WorkflowRuntime.WorkflowDefinitions;
        const name = yield* required(input, "name");
        return input.action === "save"
          ? yield* definitions.save(name, yield* required(input, "source"))
          : yield* definitions.remove(name);
      }),
    ),
  ),
});
