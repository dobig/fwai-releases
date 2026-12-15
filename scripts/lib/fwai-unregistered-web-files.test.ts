// oxlint-disable effecttsgo/node-builtin-import -- reads the committed tsconfig and knip lists
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { describe, expect, it } from "vite-plus/test";

const ROOT = NodePath.join(import.meta.dirname, "../..");
const WEB = NodePath.join(ROOT, "apps/web");

const readJsonc = (path: string): Record<string, unknown> =>
  JSON.parse(
    NodeFS.readFileSync(path, "utf8")
      .replace(/("(?:\\.|[^"\\])*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (_match, string) => string ?? "")
      .replace(/,(\s*[}\]])/g, "$1"),
  );

const unregistered = readJsonc(NodePath.join(WEB, "tsconfig.fwai.json")).exclude as string[];

describe("upstream web files fwai keeps unregistered", () => {
  it("are listed once, in apps/web/tsconfig.fwai.json, and still exist", () => {
    expect(unregistered.length).toBeGreaterThan(0);
    for (const file of unregistered) expect(NodeFS.existsSync(NodePath.join(WEB, file))).toBe(true);
    const web = readJsonc(NodePath.join(WEB, "tsconfig.json"));
    expect(web.extends).toContain("./tsconfig.fwai.json");
    // An exclude of its own would replace the inherited list instead of adding to it.
    expect(web).not.toHaveProperty("exclude");
  });

  it("are ignored by knip, which cannot read the tsconfig list", () => {
    const knip = readJsonc(NodePath.join(ROOT, "knip.jsonc")) as {
      workspaces: Record<string, { ignore?: string[] }>;
    };
    expect(knip.workspaces["apps/web"]?.ignore).toEqual(expect.arrayContaining(unregistered));
  });
});
