/**
 * fwai: apps/desktop's build of the --require preload a local server gets when it runs from a
 * desktop runtime bundle (apps/desktop/src/fwai/hotUpdate/serverModuleHooks.ts).
 */
export const fwaiServerModuleHooksPack = {
  format: "cjs",
  outDir: "dist-electron",
  dts: false,
  sourcemap: true,
  outExtensions: () => ({ js: ".cjs" }),
  entry: { fwaiServerModuleHooks: "src/fwai/hotUpdate/serverModuleHooksEntry.ts" },
  clean: false,
} as const;
