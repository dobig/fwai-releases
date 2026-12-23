// fwai: `fwai_issue_update` edits an issue's title, body, labels and assignees through
// IssueService.update, the call the issue panel makes. Registered beside upstream's issue tools
// (toolRegistration.ts `toolkitLayers`), whose target arguments and errors it shares.
import { FwaiIssueEditFields, type IssueRef } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as IssueService from "../../issue/IssueService.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../McpInvocationContext.ts";
import * as McpToolAccess from "../McpToolAccess.ts";
import {
  IssueProjectNotFoundError,
  IssueProjectRequiredError,
  IssueTargetIncompleteError,
  IssueTargetInput,
  IssueToolError,
  IssueWriteResult,
} from "../toolkits/issues/tools.ts";
import * as FwaiIssueTools from "./issueToolActions.ts";

export const FWAI_ISSUE_UPDATE_TOOL = "fwai_issue_update";

const IssueUpdateTool = Tool.make(FWAI_ISSUE_UPDATE_TOOL, {
  description:
    "Edit an issue's title, body, labels or assignees on its tracker, for everyone who sees the issue. Pass at least one. labels and assignees replace the whole set; read_issue shows the current ones. Move its state with set_issue_state.",
  parameters: Schema.Struct({ ...IssueTargetInput.fields, ...FwaiIssueEditFields }),
  success: IssueWriteResult,
  failure: IssueToolError,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    Orchestrator.OrchestratorV2,
    IssueService.IssueService,
  ],
})
  .annotate(Tool.Title, "Edit issue")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true);

export const IssueUpdateToolkit = Toolkit.make(IssueUpdateTool);

interface Target extends IssueRef {
  readonly host: string;
  readonly url: string | null;
}

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const issues = yield* IssueService.IssueService;

  const callerProjectId = Effect.fn("FwaiIssueUpdate.callerProjectId")(function* () {
    const scope = yield* McpInvocationContext.requireMcpCapability("issues");
    if (scope.thread === undefined) return undefined;
    const shell = yield* engine
      .getThreadShell(scope.thread.threadId)
      .pipe(Effect.orElseSucceed(() => null));
    return shell?.projectId;
  });

  /** As upstream's issue tools resolve a URL or a key (toolkits/issues/handlers.ts). */
  const resolveTarget = Effect.fn("FwaiIssueUpdate.resolveTarget")(function* (
    input: IssueTargetInput,
  ) {
    yield* McpInvocationContext.requireMcpCapability("issues");
    if (input.url !== undefined) {
      const preferred = input.projectId ?? (yield* callerProjectId());
      const resolved = yield* issues.resolveUrl(input.url, preferred);
      return { ...resolved, url: input.url } satisfies Target;
    }
    if (input.key === undefined) return yield* new IssueTargetIncompleteError();
    const projectId = input.projectId ?? (yield* callerProjectId());
    if (projectId === undefined) return yield* new IssueProjectRequiredError();
    const scope = yield* issues.projectScope(projectId, { key: input.key }).pipe(
      Effect.catchTags({
        IssueUnavailableError: () => Effect.fail(new IssueProjectNotFoundError({ projectId })),
      }),
    );
    return { ...scope, key: input.key, url: null } satisfies Target;
  });

  const refOf = (target: Target): IssueRef & { readonly host: string } => ({
    projectId: target.projectId,
    tracker: target.tracker,
    host: target.host,
    scope: target.scope,
    key: target.key,
  });

  const identityOf = (target: Target) => ({
    ...refOf(target),
    ...(target.url === null ? {} : { url: target.url }),
  });

  const actions = FwaiIssueTools.make({ issues, resolveTarget, refOf, identityOf });

  return {
    [FWAI_ISSUE_UPDATE_TOOL]: McpToolAccess.writesWithCapability(actions.update),
  } satisfies McpToolAccess.Handlers<typeof IssueUpdateToolkit.tools>;
});

export const layer = McpToolAccess.toLayer(IssueUpdateToolkit, make);
