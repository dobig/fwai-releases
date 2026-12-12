// oxlint-disable effecttsgo/node-builtin-import -- maintainer script helper, run by Node and Vitest.
// fwai: GT looks a translation up by a hash of its English source text, and the builds brand that
// text (fwai-brand-copy.ts), so a branded string would miss its catalog entry. These catalogs hold
// each brand-bearing entry again under the branded text's hash, with the translation branded too.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";

import { fwaiBrandCopy } from "./fwai-brand-copy.ts";

type Catalog = Readonly<Record<string, unknown>>;

export interface BrandedTranslationApp {
  readonly dir: string;
  /** The GT package the app renders with; it carries the hash GT looks entries up by. */
  readonly gtPackage: string;
}

export const BRANDED_TRANSLATION_APPS: ReadonlyArray<BrandedTranslationApp> = [
  { dir: "apps/web", gtPackage: "gt-react" },
  { dir: "apps/mobile", gtPackage: "gt-react-native" },
  { dir: "apps/desktop", gtPackage: "gt-i18n" },
];

export const BRANDED_TRANSLATIONS_FILE = "src/fwai/brandedTranslations.json";
const CATALOG_DIR = "src/i18n/translations";

type DataFormat = "MESSAGE_TREE" | "JSX";

type HashSource = (input: { readonly source: unknown; readonly dataFormat: DataFormat }) => string;

/** GT v12 keys a template message by its tree and a `<T>` block by its JSX; context-keyed entries match neither. */
export const catalogDataFormat = (
  hashSource: HashSource,
  key: string,
  source: unknown,
): DataFormat | null =>
  (["MESSAGE_TREE", "JSX"] as const).find(
    (dataFormat) => hashSource({ source, dataFormat }) === key,
  ) ?? null;

export function loadHashSource(appDir: string, gtPackage: string): HashSource {
  const fromApp = NodeModule.createRequire(NodePath.join(appDir, "package.json"));
  const fromGt = NodeModule.createRequire(fromApp.resolve(gtPackage));
  return (fromGt("generaltranslation/id") as { hashSource: HashSource }).hashSource;
}

const readCatalog = (path: string): Catalog => JSON.parse(NodeFS.readFileSync(path, "utf8"));

/** Translations are prose with no ids in them, so a bare "T3" ("T3-Konto") is the product too. */
export const brandTranslation = (text: string) =>
  fwaiBrandCopy(text, { identity: true }).replace(/(?<![\w.\-/])T3(?![\w.])/g, "fwai");

/**
 * A `<T>` entry's text is its strings and each element's `c` children; tags and ids are not. A
 * message tree's text is its strings, including each plural or select branch.
 */
export const mapJsxText = (node: unknown, text: (value: string) => string): unknown => {
  if (typeof node === "string") return text(node);
  if (Array.isArray(node)) return node.map((child) => mapJsxText(child, text));
  if (node !== null && typeof node === "object") {
    if ("c" in node) return { ...node, c: mapJsxText((node as { readonly c: unknown }).c, text) };
    if (!("t" in node))
      return Object.fromEntries(
        Object.entries(node).map(([branch, value]) => [branch, mapJsxText(value, text)]),
      );
  }
  return node;
};

export interface BrandedTranslations {
  readonly catalogs: Record<string, Record<string, unknown>>;
  /** Brand-bearing entries keyed with a context, which cannot be re-keyed. */
  readonly unsupported: ReadonlyArray<string>;
}

export function brandedTranslations(repoRoot: string, app: BrandedTranslationApp) {
  const appDir = NodePath.join(repoRoot, app.dir);
  const catalogDir = NodePath.join(appDir, CATALOG_DIR);
  const hashSource = loadHashSource(appDir, app.gtPackage);
  const english = readCatalog(NodePath.join(catalogDir, "en.json"));
  const unsupported: Array<string> = [];
  const catalogs: Record<string, Record<string, unknown>> = {};
  const locales = NodeFS.readdirSync(catalogDir)
    .filter((file) => file.endsWith(".json") && file !== "en.json")
    .map((file) => file.slice(0, -".json".length))
    .toSorted();
  for (const locale of locales) {
    const translated = readCatalog(NodePath.join(catalogDir, `${locale}.json`));
    const aliases: Record<string, unknown> = {};
    for (const [key, source] of Object.entries(english)) {
      const dataFormat = catalogDataFormat(hashSource, key, source);
      if (dataFormat === null) {
        // A context is part of the key but not of the catalog, so such an entry cannot be re-keyed.
        if (fwaiBrandCopy(JSON.stringify(source), { identity: true }) !== JSON.stringify(source))
          unsupported.push(`${app.dir} ${key}`);
        continue;
      }
      const translation = translated[key];
      if (translation === undefined) continue;
      // A file on the identity list brands more than the product names; alias both spellings.
      const brandedTranslation = mapJsxText(translation, brandTranslation);
      for (const identity of [false, true]) {
        const branded = mapJsxText(source, (text) => fwaiBrandCopy(text, { identity }));
        // An unbranded source keeps its key; it is re-filed only when its translation names us.
        if (
          JSON.stringify(branded) === JSON.stringify(source) &&
          JSON.stringify(brandedTranslation) === JSON.stringify(translation)
        )
          continue;
        aliases[hashSource({ source: branded, dataFormat })] = brandedTranslation;
      }
    }
    if (Object.keys(aliases).length > 0) catalogs[locale] = aliases;
  }
  return { catalogs, unsupported: [...new Set(unsupported)] } satisfies BrandedTranslations;
}

export const formatBrandedTranslations = (translations: BrandedTranslations) =>
  `${JSON.stringify(translations.catalogs, null, 2)}\n`;
