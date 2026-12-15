// Imported first by main.tsx, before anything captures `fetch` or `WebSocket`.
import { installCnEdge } from "@t3tools/client-runtime/fwai/cn-edge";
import { cnEdgeEnabled } from "@t3tools/shared/fwaiCnEdge";

installCnEdge({
  enabled: cnEdgeEnabled(
    (import.meta.env as { readonly VITE_T3CODE_FWAI_CN_EDGE?: string }).VITE_T3CODE_FWAI_CN_EDGE,
  ),
});
