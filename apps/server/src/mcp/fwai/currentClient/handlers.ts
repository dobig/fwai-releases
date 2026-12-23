import * as Effect from "effect/Effect";

import * as McpToolAccess from "../../McpToolAccess.ts";
import { requestOriginClient } from "./originClient.ts";
import { FWAI_CURRENT_CLIENT_TOOL, FwaiCurrentClientToolkit } from "./tools.ts";

export const layer = McpToolAccess.toLayer(FwaiCurrentClientToolkit, {
  [FWAI_CURRENT_CLIENT_TOOL]: McpToolAccess.reads((_input) =>
    requestOriginClient({ action: "info" }).pipe(
      Effect.flatMap((result) =>
        result.action === "info"
          ? Effect.succeed({ client: result.client })
          : Effect.die("The client answered another action."),
      ),
    ),
  ),
});
