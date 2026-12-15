import "vite-plus/test/config";
import { defineConfig } from "vite-plus";

import { fwaiBrandPlugin } from "../../scripts/lib/fwai-brand-vite-plugin.ts"; // fwai:

export default defineConfig({
  plugins: [fwaiBrandPlugin()], // fwai:
  test: {
    environment: "node",
    include: ["src/**/*.test.ts"],
    setupFiles: [
      "../shared/src/testing/i18n.ts",
      "../shared/src/testing/longTempDir.ts",
      "../shared/src/testing/providerEnv.ts",
      "../shared/src/testing/gitEnv.ts",
    ],
  },
});
