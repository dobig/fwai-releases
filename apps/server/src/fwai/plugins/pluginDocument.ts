// fwai: a plugin's signed sandbox document, served on the asset route like an MCP app's. The
// URL names one plugin revision; every request checks the plugin still serves it, reads its two
// files once and re-hashes those bytes, then injects the approved CSP and the bridge bootstrap
// and the `window.fwai` SDK into the same bytes. A mismatch marks the plugin broken and answers 409.
import type { FwaiPluginAssetResource } from "@t3tools/contracts";
import {
  injectMcpAppCookieBootstrap,
  injectMcpAppCsp,
  injectMcpAppDocumentBootstrap,
  injectMcpAppThemeBootstrap,
  readMcpAppCsp,
} from "@t3tools/shared/mcpApp";
import { injectFwaiPluginSdk } from "@t3tools/shared/fwaiPluginBridge";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import { FwaiPluginService } from "./FwaiPluginService.ts";

export const FwaiPluginAssetClaims = Schema.Struct({
  version: Schema.Literal(1),
  kind: Schema.Literal("fwai-plugin"),
  pluginId: Schema.String,
  contentRevision: Schema.String,
  mcpAppDocumentId: Schema.String,
  expiresAt: Schema.Number,
});
export type FwaiPluginAssetClaims = typeof FwaiPluginAssetClaims.Type;

export interface FwaiPluginResolvedAsset {
  readonly kind: "fwai-plugin";
  readonly pluginId: string;
  readonly contentRevision: string;
  readonly mcpAppDocumentProof?: string;
}

export const fwaiPluginAssetClaims = (resource: FwaiPluginAssetResource, expiresAt: number) => ({
  claims: {
    version: 1,
    kind: "fwai-plugin",
    pluginId: resource.pluginId,
    contentRevision: resource.contentRevision,
    mcpAppDocumentId: resource.mcpAppDocumentId,
    expiresAt,
  } satisfies FwaiPluginAssetClaims,
  fileName: "index.html",
});

/** Attachments and plugin documents carry an MCP app document proof. */
export const hasMcpAppDocument = <C extends { readonly kind: string }>(
  claims: C,
): claims is C & { readonly mcpAppDocumentId?: string | undefined } =>
  claims.kind === "attachment" || claims.kind === "fwai-plugin";

export const resolve = <E>(claims: FwaiPluginAssetClaims, proof: Effect.Effect<string, E>) =>
  proof.pipe(
    Effect.option,
    Effect.map((signed): FwaiPluginResolvedAsset => ({
      kind: "fwai-plugin",
      pluginId: claims.pluginId,
      contentRevision: claims.contentRevision,
      ...(Option.isSome(signed) ? { mcpAppDocumentProof: signed.value } : {}),
    })),
  );

const CONTENT_TYPE = "text/html; charset=utf-8";
const DOCUMENT_HEADERS = {
  "Content-Security-Policy": "sandbox allow-scripts allow-forms",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "private, no-store",
  "X-Content-Type-Options": "nosniff",
} as const;

export const fwaiPluginDocumentResponse = Effect.fn("FwaiPluginDocument.response")(function* (
  asset: FwaiPluginResolvedAsset,
  request: HttpServerRequest.HttpServerRequest,
) {
  const service = yield* Effect.serviceOption(FwaiPluginService);
  if (Option.isNone(service)) return HttpServerResponse.text("Not Found", { status: 404 });
  const document = yield* service.value.readDocument(asset.pluginId, asset.contentRevision);
  if (document._tag === "unavailable") {
    return HttpServerResponse.text("Not Found", { status: 404 });
  }
  if (document._tag === "integrity") {
    return HttpServerResponse.text("The plugin's files changed on disk; install it again.", {
      status: 409,
      headers: { "Cache-Control": "private, no-store" },
    });
  }
  // As for MCP apps: the proof goes only into a frame's own navigation, never a readable fetch.
  const isFrameNavigation =
    request.headers.origin === undefined &&
    (request.headers["sec-fetch-mode"] ?? "navigate") === "navigate" &&
    (request.headers["sec-fetch-dest"] ?? "iframe") === "iframe";
  const proof = asset.mcpAppDocumentProof;
  const withPolicy = injectMcpAppCsp(
    new TextDecoder().decode(document.html),
    readMcpAppCsp(document.summary.approvedCsp ?? undefined),
  );
  const html = injectFwaiPluginSdk(
    injectMcpAppCookieBootstrap(injectMcpAppThemeBootstrap(withPolicy)),
  );
  const body = new TextEncoder().encode(
    proof === undefined || isFrameNavigation ? injectMcpAppDocumentBootstrap(html, proof) : html,
  );
  return request.method === "HEAD"
    ? HttpServerResponse.empty({
        status: 200,
        headers: { ...DOCUMENT_HEADERS, "Content-Type": CONTENT_TYPE },
      })
    : HttpServerResponse.uint8Array(body, {
        status: 200,
        contentType: CONTENT_TYPE,
        headers: DOCUMENT_HEADERS,
      });
});
