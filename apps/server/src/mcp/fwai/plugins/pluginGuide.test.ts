// fwai: the plugin guide `fwai_plugins` returns for `guide` keeps up with what plugins can do: every
// bridge method, permission and icon, and an example manifest and page the server accepts.
import { describe, expect, it } from "@effect/vitest";
import { FwaiPluginIconId, FwaiPluginManifest, FwaiPluginPermission } from "@t3tools/contracts";
import { FWAI_PLUGIN_METHODS } from "@t3tools/shared/fwaiPluginBridge";
import { mcpAppContentSecurityPolicy } from "@t3tools/shared/mcpApp";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { makeBundle } from "../../../fwai/plugins/pluginFiles.ts";
import { collaboratorMayCall } from "../permissions/collaboratorRole.ts";
import {
  FWAI_PLUGIN_GUIDE,
  PLUGIN_GUIDE_EXAMPLE_HTML,
  PLUGIN_GUIDE_EXAMPLE_MANIFEST,
  PLUGIN_GUIDE_EXAMPLE_TOOLS_JS,
} from "./pluginGuide.ts";

const decodeManifest = Schema.decodeSync(FwaiPluginManifest);
const apiBlock = FWAI_PLUGIN_GUIDE.slice(
  FWAI_PLUGIN_GUIDE.indexOf("interface Fwai {"),
  FWAI_PLUGIN_GUIDE.indexOf("interface Theme"),
);

// Top-level methods sit at two spaces; a namespace's own block ends at its closing brace, so
// threads.list cannot pass on storage.list's signature.
const signatureScope = (method: string) => {
  const [ns, fn] = method.split(".");
  if (fn === undefined) return { scope: apiBlock, needle: `\n  ${ns}(` };
  const start = apiBlock.indexOf(`\n  ${ns}: {`);
  return {
    scope: start === -1 ? "" : apiBlock.slice(start, apiBlock.indexOf("\n  }", start + 1)),
    needle: `\n    ${fn}(`,
  };
};

const R = "https://r.example";
const F = "https://f.example";
const policy = new Map(
  mcpAppContentSecurityPolicy({ resourceDomains: [R], frameDomains: [F] })
    .split("; ")
    .map((directive) => {
      const [name = "", ...sources] = directive.split(" ");
      return [name, sources.toSorted()] as const;
    }),
);

describe("the plugin guide", () => {
  it("documents every window.fwai method, permission and icon", () => {
    expect(apiBlock).not.toBe("");
    for (const method of [...FWAI_PLUGIN_METHODS, "onThemeChange"]) {
      expect(FWAI_PLUGIN_GUIDE, method).toContain(method);
      const { scope, needle } = signatureScope(method);
      expect(scope, `${method} has a signature`).toContain(needle);
    }
    for (const permission of FwaiPluginPermission.literals) {
      expect(FWAI_PLUGIN_GUIDE, permission).toContain(`- ${permission}:`);
    }
    for (const icon of FwaiPluginIconId.literals) {
      expect(FWAI_PLUGIN_GUIDE, icon).toMatch(new RegExp(`[ ,]${icon}[,.]`));
    }
  });

  it("shows an example the server accepts, with a page whose script parses", () => {
    expect(() => decodeManifest(PLUGIN_GUIDE_EXAMPLE_MANIFEST)).not.toThrow();
    expect(FWAI_PLUGIN_GUIDE).toContain(JSON.stringify(PLUGIN_GUIDE_EXAMPLE_MANIFEST, null, 2));
    expect(FWAI_PLUGIN_GUIDE).toContain(PLUGIN_GUIDE_EXAMPLE_HTML);
    expect(FWAI_PLUGIN_GUIDE).toContain(PLUGIN_GUIDE_EXAMPLE_TOOLS_JS);
    const script = /<script>([\s\S]*)<\/script>/.exec(PLUGIN_GUIDE_EXAMPLE_HTML)?.[1] ?? "";
    expect(script).toContain("fwai.storage.subscribe");
    expect(() => new Function(script)).not.toThrow();
  });

  it("states the sandbox's CSP as the page gets it", () => {
    const sandbox = FWAI_PLUGIN_GUIDE.slice(FWAI_PLUGIN_GUIDE.indexOf("## Sandbox"));
    const rules = [
      {
        line: "- Scripts and styles: inline, or from origins in csp.resourceDomains. Not from data: or blob: URLs, and no Web Workers.",
        directives: { "script-src": ["'unsafe-inline'", R], "style-src": ["'unsafe-inline'", R] },
      },
      {
        line: "- Images and media: inline, data: and blob: URLs, or csp.resourceDomains. Fonts: data: URLs or csp.resourceDomains.",
        directives: {
          "img-src": ["blob:", "data:", R],
          "media-src": ["blob:", "data:", R],
          "font-src": ["data:", R],
        },
      },
      {
        line: "- Iframes: blob: URLs, or origins in csp.frameDomains.",
        directives: { "frame-src": ["blob:", F] },
      },
    ];
    for (const { line, directives } of rules) {
      expect(sandbox).toContain(line);
      for (const [name, sources] of Object.entries(directives)) {
        expect(policy.get(name), name).toEqual(sources.toSorted());
      }
    }
    // Workers fall back to script-src when neither worker-src nor child-src is set.
    expect(policy.has("worker-src")).toBe(false);
    expect(policy.has("child-src")).toBe(false);
    expect(policy.get("default-src")).toEqual(["'none'"]);
    expect(policy.get("connect-src")).toEqual(["'none'"]);
  });

  it.effect("rejects an empty csp list, as the guide says", () =>
    Effect.gen(function* () {
      expect(FWAI_PLUGIN_GUIDE).toContain(
        "Leave out a list you do not use; an empty list is rejected.",
      );
      const manifest = (csp: object) => JSON.stringify({ ...PLUGIN_GUIDE_EXAMPLE_MANIFEST, csp });
      const html = new TextEncoder().encode(PLUGIN_GUIDE_EXAMPLE_HTML);
      const tools = new TextEncoder().encode(PLUGIN_GUIDE_EXAMPLE_TOOLS_JS);
      yield* makeBundle(manifest({ connectDomains: [R] }), html, tools);
      const error = yield* Effect.flip(
        makeBundle(manifest({ connectDomains: [R], resourceDomains: [] }), html, tools),
      );
      expect(error.code).toBe("invalid_manifest");
    }),
  );

  it("is refused to another account's run, like every plugin action", () => {
    expect(collaboratorMayCall("fwai_plugins", { action: "guide" })).toBe(false);
  });
});
