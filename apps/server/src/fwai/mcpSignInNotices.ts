// fwai: the thread's MCP Sign in notices for the MCP tools, built as McpGatewayHttp's in server.ts.
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Layer from "effect/Layer";

import * as McpSignInNotices from "../mcp/McpSignInNotices.ts";
import * as ProjectionStoreV2 from "../orchestration-v2/ProjectionStore.ts";
import * as RuntimeLayer from "../orchestration-v2/runtimeLayer.ts";

export const layer = McpSignInNotices.layer.pipe(
  Layer.provide(
    Layer.mergeAll(ProjectionStoreV2.layer, RuntimeLayer.layerEventSink, IdAllocator.layer),
  ),
);
