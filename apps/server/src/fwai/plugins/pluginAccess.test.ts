// fwai: the scope each plugin method needs (collaborator refusals are in ThreadAccessPolicy.test.ts
// and collaboratorAccess.test.ts), and the signed document serving only the active, intact
// revision.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSessionId,
  AuthSettingsWriteScope,
  FWAI_PLUGIN_RPC_SCOPES,
  FWAI_PLUGIN_WS_METHODS,
} from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as HttpServerRequest from "effect/http/HttpServerRequest";

import { requiredScopeForRpcMethod } from "../../auth/RpcAuthorization.ts";
import * as ServerConfig from "../../config.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as ThreadAccessPolicy from "../../threadShare/ThreadAccessPolicy.ts";
import { FwaiPluginService, layer as pluginsLayer } from "./FwaiPluginService.ts";
import {
  fwaiPluginAssetClaims,
  fwaiPluginDocumentResponse,
  hasMcpAppDocument,
  resolve,
} from "./pluginDocument.ts";

const pluginResource = {
  _tag: "fwai-plugin",
  pluginId: "board",
  contentRevision: "a".repeat(64),
  mcpAppDocumentId: "7c9e6679-7425-40de-944b-e07fc1f90ae7",
} as const;

describe("plugin access", () => {
  it("asks settings write to install and manage, read to look, operate to write and generate", () => {
    for (const [method, scope] of Object.entries(FWAI_PLUGIN_RPC_SCOPES)) {
      assert.strictEqual(requiredScopeForRpcMethod(method), scope, method);
    }
    const M = FWAI_PLUGIN_WS_METHODS;
    assert.strictEqual(requiredScopeForRpcMethod(M.pluginsConfirmInstall), AuthSettingsWriteScope);
    assert.strictEqual(requiredScopeForRpcMethod(M.pluginsBridgeRead), AuthOrchestrationReadScope);
    assert.strictEqual(
      requiredScopeForRpcMethod(M.pluginsBridgeModelGenerate),
      AuthOrchestrationOperateScope,
    );
    // A share grants only the orchestration scopes, never settings write.
    assert.notInclude(ThreadAccessPolicy.COLLABORATOR_SCOPES, AuthSettingsWriteScope);
  });

  const layerDocument = pluginsLayer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        SqlitePersistence.layerMemory,
        SecureRandom.layerWebCrypto,
        ServerSettings.ServerSettingsService.layerTest({ fwaiPluginsEnabled: true }),
        ServerConfig.layerTest(process.cwd(), { prefix: "fwai-plugin-doc-" }).pipe(
          Layer.provide(NodeServices.layer),
        ),
      ),
    ),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

  it.effect("serves the active revision with its policy, and 409 once its files change", () =>
    Effect.gen(function* () {
      const plugins = yield* FwaiPluginService;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;
      const source = yield* fs.makeTempDirectoryScoped({ prefix: "fwai-plugin-src-" });
      yield* fs.writeFileString(
        path.join(source, "manifest.json"),
        JSON.stringify({
          id: "board",
          name: "Board",
          version: "1",
          entry: "index.html",
          permissions: [],
          csp: { connectDomains: ["https://api.example.com"] },
        }),
      );
      yield* fs.writeFileString(path.join(source, "index.html"), "<!doctype html><p>board</p>");
      const inspection = yield* plugins.inspectSource(
        { sessionId: AuthSessionId.make("s") },
        { source: { _tag: "local", path: source } },
      );
      const installed = yield* plugins.confirmInstall(
        { sessionId: AuthSessionId.make("s") },
        { inspectionId: inspection.inspectionId!, expectedRevision: inspection.contentRevision },
      );
      const proof = "document-proof";
      const claims = fwaiPluginAssetClaims(
        { ...pluginResource, contentRevision: installed.activeRevision! },
        60_000,
      );
      assert.isTrue(hasMcpAppDocument(claims.claims));
      const asset = yield* resolve(claims.claims, Effect.succeed(proof));
      const issued = {
        relativeUrl: `/api/assets/token/${claims.fileName}`,
        mcpAppDocumentProof: proof,
      };
      const request = HttpServerRequest.fromWeb(
        new Request(`http://localhost${issued.relativeUrl}`, {
          headers: { "sec-fetch-dest": "iframe", "sec-fetch-mode": "navigate" },
        }),
      );
      const served = yield* fwaiPluginDocumentResponse(asset, request);
      assert.strictEqual(served.status, 200);
      assert.strictEqual(
        served.headers["content-security-policy"],
        "sandbox allow-scripts allow-forms",
      );
      assert.strictEqual(served.headers["cache-control"], "private, no-store");
      assert.strictEqual(served.headers["referrer-policy"], "no-referrer");
      const body =
        served.body._tag === "Uint8Array" ? new TextDecoder().decode(served.body.body) : "";
      assert.include(body, "connect-src https://api.example.com");
      assert.include(body, "form-action 'none'");
      assert.include(body, issued.mcpAppDocumentProof!);
      assert.include(body, "<p>board</p>");
      // The bridge SDK runs under the document's CSP and before the plugin's own code.
      const sdkAt = body.indexOf('Object.defineProperty(window,"fwai"');
      assert.isAbove(sdkAt, body.indexOf("form-action 'none'"));
      assert.isBelow(sdkAt, body.indexOf("<p>board</p>"));
      yield* fs.writeFileString(
        path.join(
          config.stateDir,
          "plugins",
          "board",
          "revisions",
          installed.activeRevision!,
          "manifest.json",
        ),
        JSON.stringify({
          id: "board",
          name: "Board",
          version: "1",
          entry: "index.html",
          permissions: ["threads:write"],
        }),
      );
      assert.strictEqual((yield* fwaiPluginDocumentResponse(asset, request)).status, 409);
      const [broken] = (yield* plugins.list({ sessionId: AuthSessionId.make("s") })).plugins;
      assert.isNotNull(broken?.integrityError);
      // Broken stays broken until reinstalled: the next request is not found, not served.
      assert.strictEqual((yield* fwaiPluginDocumentResponse(asset, request)).status, 404);
    }).pipe(Effect.scoped, Effect.provide(layerDocument)),
  );
});
