// fwai: checks `scripts/check-changed.ts` runs for fwai's own generated files and records.
import { nativeInputsMayChange } from "./fwai-mobile-native-inputs.ts";

const TOOL_WORKER_INPUTS = [
  "apps/server/src/fwai/plugins/tools/",
  "apps/server/package.json",
  "pnpm-lock.yaml",
  "scripts/fwai-plugin-tool-worker.ts",
];

/** `[name, vp arguments]` for each fwai check the changed files call for. */
export const fwaiCheckSteps = (
  files: ReadonlyArray<string>,
): ReadonlyArray<readonly [string, ReadonlyArray<string>]> => [
  ...(files.some((file) => TOOL_WORKER_INPUTS.some((input) => file.startsWith(input)))
    ? ([
        [
          "plugin tool worker (generated)",
          ["exec", "node", "scripts/fwai-plugin-tool-worker.ts", "--check"],
        ],
      ] as const)
    : []),
  // Older installed builds take the same hot updates (docs/fwai/release.md, "Supported builds").
  ...(nativeInputsMayChange(files) || files.includes("scripts/lib/fwai-mobile-support.json")
    ? ([
        [
          "mobile native inputs (recorded as compatible)",
          ["exec", "node", "scripts/fwai-mobile-update.ts", "native-inputs"],
        ],
      ] as const)
    : []),
];
