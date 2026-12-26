// fwai: checks `scripts/check-changed.ts` runs for fwai's own generated files.

const TOOL_WORKER_INPUTS = [
  "apps/server/src/fwai/plugins/tools/",
  "apps/server/package.json",
  "pnpm-lock.yaml",
  "scripts/fwai-plugin-tool-worker.ts",
];

/** `[name, vp arguments]` for each fwai check the changed files call for. */
export const fwaiCheckSteps = (
  files: ReadonlyArray<string>,
): ReadonlyArray<readonly [string, ReadonlyArray<string>]> =>
  files.some((file) => TOOL_WORKER_INPUTS.some((input) => file.startsWith(input)))
    ? [
        [
          "plugin tool worker (generated)",
          ["exec", "node", "scripts/fwai-plugin-tool-worker.ts", "--check"],
        ],
      ]
    : [];
