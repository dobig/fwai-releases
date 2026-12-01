// @effect-diagnostics nodeBuiltinImport:off - reads the committed catalogs.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

import { fwaiBrandCopy } from "./fwai-brand-copy.ts";
import {
  BRANDED_TRANSLATION_APPS,
  BRANDED_TRANSLATIONS_FILE,
  brandedTranslations,
  formatBrandedTranslations,
  loadHashSource,
  mapJsxText,
} from "./fwai-brand-translations.ts";

const repoRoot = NodePath.resolve(import.meta.dirname, "../..");

describe("fwai branded translations", () => {
  it.each(BRANDED_TRANSLATION_APPS)("$dir's aliases match its GT catalogs", (app) => {
    const translations = brandedTranslations(repoRoot, app);
    expect(translations.unsupported).toEqual([]);
    expect(
      NodeFS.readFileSync(NodePath.join(repoRoot, app.dir, BRANDED_TRANSLATIONS_FILE), "utf8"),
      "run node scripts/fwai-brand-translations.ts",
    ).toBe(formatBrandedTranslations(translations));
  });

  it.each(BRANDED_TRANSLATION_APPS)("$dir files its brand-bearing translations branded", (app) => {
    const { catalogs } = brandedTranslations(repoRoot, app);
    for (const [locale, aliases] of Object.entries(catalogs)) {
      for (const text of Object.values(aliases)) {
        expect(JSON.stringify(text), locale).not.toMatch(/T3 Code|T3 Connect/);
      }
    }
    // Every translated catalog carries brand-bearing entries since upstream translated the app.
    const locales = NodeFS.readdirSync(NodePath.join(repoRoot, app.dir, "src/i18n/translations"))
      .filter((file) => file.endsWith(".json") && file !== "en.json")
      .map((file) => file.slice(0, -".json".length));
    expect(Object.keys(catalogs).toSorted()).toEqual(locales.toSorted());
  });

  // What a user sees: the app's source text as the build brands it (Metro's Babel plugin on
  // mobile, Vite elsewhere), looked up by its hash in the catalog the app loads (upstream's
  // catalog with withBrandedTranslations' aliases on top), else that branded English.
  it.each(BRANDED_TRANSLATION_APPS)(
    "$dir shows no upstream product name in any language",
    async (app) => {
      const dir = NodePath.join(repoRoot, app.dir, "src/i18n/translations");
      const read = (file: string): Record<string, unknown> =>
        JSON.parse(NodeFS.readFileSync(NodePath.join(dir, file), "utf8"));
      const english = read("en.json");
      // Each app's own loader (src/fwai/brandedTranslations.ts), so a catalog loaded without its
      // aliases fails here. Imported by path: the apps' sources are not in this package's tsconfig.
      const loader = NodePath.join(repoRoot, app.dir, "src/fwai/brandedTranslations.ts");
      const { withBrandedTranslations: withAliases } = (await import(loader)) as {
        readonly withBrandedTranslations: <A>(locale: string, catalog: A) => A;
      };
      const hashSource = loadHashSource(NodePath.join(repoRoot, app.dir), app.gtPackage);
      const upstreamName = /T3 Code|T3 Connect|T3 Account/;
      const leaks: Array<string> = [];
      const untranslated: Array<string> = [];
      for (const file of NodeFS.readdirSync(dir).filter((name) => name !== "en.json")) {
        const locale = file.slice(0, -".json".length);
        const upstream = read(file);
        const catalog = withAliases(locale, upstream);
        for (const [key, source] of Object.entries(english)) {
          const dataFormat = typeof source === "string" ? "ICU" : "JSX";
          // Only entries the catalog keys by source alone; entries with a context keep upstream's key.
          if (hashSource({ source, dataFormat }) !== key) continue;
          for (const identity of [false, true]) {
            const shown = mapJsxText(source, (text) => fwaiBrandCopy(text, { identity }));
            const found = catalog[hashSource({ source: shown, dataFormat })];
            if (upstreamName.test(JSON.stringify(found ?? shown))) leaks.push(`${locale} ${key}`);
            // A branded entry that upstream translated is shown translated, not in English.
            if (
              found === undefined &&
              key in upstream &&
              JSON.stringify(shown) !== JSON.stringify(source)
            ) {
              untranslated.push(`${locale} ${key}`);
            }
          }
        }
      }
      expect([...new Set(leaks)]).toEqual([]);
      expect([...new Set(untranslated)]).toEqual([]);
    },
  );
});
