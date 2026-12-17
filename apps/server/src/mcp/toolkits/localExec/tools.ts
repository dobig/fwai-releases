import {
  FWAI_RUN_ON_LOCAL_DEFAULT_TIMEOUT_MS,
  FwaiRunOnLocalError,
  FwaiRunOnLocalInput,
  FwaiRunOnLocalResult,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import { FWAI_RUN_ON_LOCAL_TOOL } from "@t3tools/shared/fwaiMcpNames";
import { McpSchema, Prompt, Tool, Toolkit } from "effect/ai";
import * as Schema from "effect/Schema";

import * as LocalExecService from "../../../fwai/localExec/LocalExecService.ts";
import { resultText } from "../../../fwai/localExec/localExecText.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

// fwai: a cloud environment's agent runs a command on the user's own computer. Registered only in
// cloud environments (mcp/fwai/toolRegistration.ts); the service decides who may.

const RunOnLocalTool = Tool.make(FWAI_RUN_ON_LOCAL_TOOL, {
  description: `Run a shell command on the user's own computer, not in this cloud environment. Use it only for what needs that computer: local tests, starting apps there, tools only it has; do everything else here. Write the command for that computer's system and shell, which this turn's note and each result's first line name (e.g. [macOS 15.2 arm64 · zsh · cwd=...]). \`cwd\` is relative to the project's folder on that computer, or to its home directory when the result says unsynced (then files here are not there); \`~\` and absolute local paths work too. stdin is closed, so the command must not prompt. The user may have to approve each command first; that wait does not count toward \`timeoutMs\` (default ${FWAI_RUN_ON_LOCAL_DEFAULT_TIMEOUT_MS / 1000}s). Nothing is queued: an offline computer fails at once. You get the output's tail; the full log stays in the cloud.`,
  parameters: FwaiRunOnLocalInput,
  success: FwaiRunOnLocalResult,
  failure: Schema.Union([FwaiRunOnLocalError, OrchestratorMcpFailure]),
  failureMode: "return",
  dependencies: [McpInvocationContext.McpInvocationContext, LocalExecService.LocalExecService],
  toModelOutput: (result) => [Prompt.textPart({ text: resultText(result) })],
})
  .annotate(Tool.Title, "Run a command on the user's computer")
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true)
  // Acts as its calling thread, so outside clients are not offered it.
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const LocalExecToolkit = Toolkit.make(RunOnLocalTool);
