#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- maintainer script.
// fwai: rewrites each app's src/fwai/brandedTranslations.json from its GT catalogs. Run after a
// sync brings new translations; `--check` exits 1 when a file is stale.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import {
  BRANDED_TRANSLATION_APPS,
  BRANDED_TRANSLATIONS_FILE,
  brandedTranslations,
  formatBrandedTranslations,
} from "./lib/fwai-brand-translations.ts";

const repoRoot = NodePath.resolve(import.meta.dirname, "..");
const check = process.argv.includes("--check");
let failed = false;
for (const app of BRANDED_TRANSLATION_APPS) {
  const translations = brandedTranslations(repoRoot, app);
  for (const entry of translations.unsupported) {
    console.error(`brand-bearing JSX translation is not aliased: ${entry}`);
    failed = true;
  }
  const path = NodePath.join(repoRoot, app.dir, BRANDED_TRANSLATIONS_FILE);
  const next = formatBrandedTranslations(translations);
  const current = NodeFS.existsSync(path) ? NodeFS.readFileSync(path, "utf8") : null;
  // The repo formatter reflows the file, so compare its data, not its text.
  if (current !== null && NodeUtil.isDeepStrictEqual(JSON.parse(current), translations.catalogs))
    continue;
  if (check) {
    console.error(
      `stale: ${NodePath.relative(repoRoot, path)} (run node scripts/fwai-brand-translations.ts)`,
    );
    failed = true;
  } else {
    NodeFS.writeFileSync(path, next);
    console.log(`wrote ${NodePath.relative(repoRoot, path)}`);
  }
}
process.exit(failed ? 1 : 0);
