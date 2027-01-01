import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { McpSchema, McpServer } from "effect/ai";
import * as Context from "effect/Context";

import * as FwaiMcpToolList from "../../../../testkit/fwai/FwaiMcpToolList.ts";
import { FwaiFeatureGate } from "../../../fwai/fwaiFeatureGate.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const listedWhen = (open: boolean) =>
  Effect.gen(function* () {
    const { tools } = yield* McpServer.McpServer;
    return tools;
  }).pipe(
    Effect.provide(
      FwaiMcpToolList.layerRegisteredTools.pipe(
        Layer.provide(
          Layer.succeed(FwaiFeatureGate, {
            environment: "prod",
            stages: { botJobs: open ? "prod" : "dev" },
            rpcs: {},
            httpPaths: {},
          }),
        ),
      ),
    ),
    Effect.scoped,
  );
const JOB_TOOLS = [
  "fwai_code_job",
  "fwai_code_job_read",
  "fwai_code_job_steps",
  "fwai_code_lookup_gate",
];
const jobField = (tool: McpSchema.Tool | undefined) =>
  (tool?.inputSchema as { readonly properties?: Record<string, unknown> } | undefined)?.properties
    ?.job;

describe("the job tools", () => {
  it.effect("are not there, nor delegate_task's job, while the feature is closed", () =>
    Effect.gen(function* () {
      const closed = yield* listedWhen(false);
      assert.isEmpty(closed.filter(({ tool }) => JOB_TOOLS.includes(tool.name)));
      assert.isUndefined(jobField(closed.find(({ tool }) => tool.name === "delegate_task")?.tool));
      const open = yield* listedWhen(true);
      assert.lengthOf(
        open.filter(({ tool }) => JOB_TOOLS.includes(tool.name)),
        JOB_TOOLS.length,
      );
      assert.isDefined(jobField(open.find(({ tool }) => tool.name === "delegate_task")?.tool));
      // Codex hides a tool from the model by this alone.
      assert.deepEqual(
        open.find(({ tool }) => tool.name === "fwai_code_lookup_gate")?.tool._meta?.ui,
        { visibility: ["app"] },
      );

      const offered = (scope: Partial<McpInvocationContext.McpInvocationScope>) =>
        Effect.sync(() =>
          open.flatMap(({ tool, annotations }) => {
            if (!JOB_TOOLS.includes(tool.name)) return [];
            const when = Context.getOrUndefined(annotations, McpSchema.EnabledWhen);
            return when?.({} as never) === true ? [tool.name] : [];
          }),
        ).pipe(
          Effect.provideService(
            McpInvocationContext.McpInvocationContext,
            scope as McpInvocationContext.McpInvocationScope,
          ),
        );
      assert.isEmpty(yield* offered({}));
      assert.deepEqual(yield* offered({ fwaiJobOwner: true }), ["fwai_code_job_steps"]);
      assert.deepEqual(yield* offered({ fwaiAgentWindow: true }), JOB_TOOLS.slice(0, 2));
      assert.deepEqual(yield* offered({ fwaiAgentWindow: true, fwaiLookupGate: true }), [
        ...JOB_TOOLS.slice(0, 2),
        "fwai_code_lookup_gate",
      ]);
    }),
  );
});
