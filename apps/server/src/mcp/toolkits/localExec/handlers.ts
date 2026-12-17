import * as Effect from "effect/Effect";

import * as LocalExecService from "../../../fwai/localExec/LocalExecService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { LocalExecToolkit } from "./tools.ts";

const handlers = {
  // Who may run what is the service's to decide, outside clients included (`not_owner`).
  run_on_local: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* LocalExecService.LocalExecService;
      return yield* service.runOnLocal(input, scope);
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof LocalExecToolkit.tools>;

export const layer = McpToolAccess.toLayer(LocalExecToolkit, handlers);
