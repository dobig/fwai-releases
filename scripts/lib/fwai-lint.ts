// oxlint-disable effecttsgo/node-builtin-import -- read synchronously while Vite loads its config
// fwai: lint inputs for the root vite.config.ts.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import fwaiMockSoup from "./fwai-legacy-mock-soup-allowlist.json" with { type: "json" };

/** fwai tests that mocked services before upstream banned mock soup; new tests use real layers. */
export const FWAI_LEGACY_MOCK_SOUP_ALLOWLIST: ReadonlyArray<string> = fwaiMockSoup;

const stripJsonc = (text: string) =>
  text
    .replace(/("(?:\\.|[^"\\])*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (_match, string) => string ?? "")
    .replace(/,(\s*[}\]])/g, "$1");

/** Upstream web files kept unregistered (apps/web/tsconfig.fwai.json): Clerk-only, never built. */
export const FWAI_UNREGISTERED_WEB_FILES: ReadonlyArray<string> = (
  JSON.parse(
    stripJsonc(
      NodeFS.readFileSync(
        NodePath.join(import.meta.dirname, "../../apps/web/tsconfig.fwai.json"),
        "utf8",
      ),
    ),
  ) as { readonly exclude: ReadonlyArray<string> }
).exclude.map((file) => `apps/web/${file}`);

/** Generated fwai sources that are neither formatted nor linted: a bundled worker, one long string. */
export const FWAI_GENERATED_FILES: ReadonlyArray<string> = [
  "apps/server/src/fwai/plugins/tools/toolWorkerSource.generated.ts",
];
