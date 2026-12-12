// oxlint-disable effecttsgo/node-builtin-import -- Vite loads this config plugin before any Effect runtime.
// fwai: brands upstream copy at build time (web, desktop and server bundles, every Vitest run).
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";

import { fwaiBrandModule } from "./fwai-brand-transform.ts";

// Vitest's on-disk module cache keys on each file's own source; the rules and the file list
// live elsewhere, so they join the key.
const BRAND_INPUTS = [
  "./fwai-brand-copy.ts",
  "./fwai-brand-transform.ts",
  "./fwai-brand-files.txt",
  "./fwai-brand-translations.ts",
];

function brandInputsHash(): string {
  const hash = NodeCrypto.createHash("sha256");
  for (const input of BRAND_INPUTS)
    hash.update(NodeFS.readFileSync(new URL(input, import.meta.url)));
  return `fwai-brand:${hash.digest("hex").slice(0, 16)}`;
}

export function fwaiBrandPlugin() {
  return {
    name: "fwai-brand",
    enforce: "pre" as const,
    configureVitest(context: {
      readonly defineCacheKeyGenerator?: (generate: () => string) => void;
    }) {
      const key = brandInputsHash();
      context.defineCacheKeyGenerator?.(() => key);
    },
    transform(code: string, id: string) {
      const branded = fwaiBrandModule(code, id);
      // Replacements never add or remove lines, so line mappings stay right without a map.
      return branded === null ? null : { code: branded, map: null };
    },
  };
}
