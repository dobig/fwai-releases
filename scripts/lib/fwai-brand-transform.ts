// oxlint-disable effecttsgo/node-builtin-import -- build tooling: Vite configs and node --import load it.
// fwai: applies `fwaiBrandCopy` to a module's string literals, template chunks, regex literals and
// JSX text, never to identifiers, comments or module specifiers.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { parseSync } from "vite-plus";

import { fwaiBrandCopy } from "./fwai-brand-copy.ts";
import { brandTranslation, mapJsxText } from "./fwai-brand-translations.ts";

const SOURCE_FILE = /\.(?:[cm]?[jt]sx?)$/;
const QUICK_CHECK = /T3|t3/;
/** A file that must keep upstream's spelling (e.g. it documents both names) opts out with this. */
const BRAND_IGNORE_MARKER = "fwai-brand-ignore-file";

const MODULE_SPECIFIER_CALLEES = new Set([
  "require",
  "require.resolve",
  "import.meta.resolve",
  "vi.mock",
  "vi.doMock",
  "vi.unmock",
  "vi.importActual",
  "vi.importMock",
  "jest.mock",
  "jest.requireActual",
]);

interface Edit {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

type Node = { readonly type: string; readonly start: number; readonly end: number } & Record<
  string,
  unknown
>;

const isNode = (value: unknown): value is Node =>
  typeof value === "object" && value !== null && typeof (value as Node).type === "string";

function calleeName(node: unknown): string | null {
  if (!isNode(node)) return null;
  if (node.type === "Identifier") return node.name as string;
  if (node.type === "MetaProperty") return "import.meta";
  if (node.type === "MemberExpression" && !node.computed) {
    const object = calleeName(node.object);
    const property = isNode(node.property) ? (node.property.name as string) : null;
    return object && property ? `${object}.${property}` : null;
  }
  return null;
}

/** Whether `filePath` is source the brand transform applies to. */
function isBrandSourceFile(filePath: string): boolean {
  const clean = filePath.split("?", 1)[0]!;
  return (
    SOURCE_FILE.test(clean) &&
    !clean.includes("/node_modules/") &&
    !clean.includes("/.repos/") &&
    !clean.endsWith(".d.ts")
  );
}

/** Returns the module with its copy rebranded, or null when nothing changes. */
export function fwaiBrandSource(
  code: string,
  filePath: string,
  options?: { readonly identity?: boolean },
): string | null {
  if (!QUICK_CHECK.test(code) || fwaiBrandCopy(code, options) === code) return null;
  if (code.includes(BRAND_IGNORE_MARKER)) return null;
  const clean = filePath.split("?", 1)[0]!;
  const parsed = parseSync(clean, code);
  if (parsed.errors.length > 0) {
    throw new Error(`fwai brand transform could not parse ${clean}: ${parsed.errors[0]?.message}`);
  }
  const edits: Edit[] = [];
  const skip = new Set<unknown>();

  const rewrite = (start: number, end: number) => {
    const original = code.slice(start, end);
    const branded = fwaiBrandCopy(original, options);
    if (branded !== original) edits.push({ start, end, text: branded });
  };

  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const child of node) visit(child);
      return;
    }
    if (!isNode(node) || skip.has(node)) return;
    switch (node.type) {
      case "ImportDeclaration":
      case "ExportAllDeclaration":
      case "ExportNamedDeclaration":
      case "ImportExpression":
        skip.add(node.source);
        break;
      case "TSImportType":
        skip.add(node.argument);
        skip.add(node.source);
        break;
      case "TSExternalModuleReference":
        skip.add(node.expression);
        break;
      case "TSModuleDeclaration":
        skip.add(node.id);
        break;
      case "CallExpression": {
        const name = calleeName(node.callee);
        if (name && MODULE_SPECIFIER_CALLEES.has(name)) skip.add((node.arguments as unknown[])[0]);
        break;
      }
      case "ExpressionStatement":
        if (typeof node.directive === "string") return;
        break;
      case "Literal":
        if (typeof node.value === "string") rewrite(node.start + 1, node.end - 1);
        else if (node.regex) rewrite(node.start, node.end);
        return;
      case "JSXText":
        rewrite(node.start, node.end);
        return;
      case "TemplateElement": {
        const raw = (node.value as { raw: string }).raw;
        const offset = code.indexOf(raw, node.start);
        if (offset >= 0 && offset + raw.length <= node.end) rewrite(offset, offset + raw.length);
        return;
      }
    }
    for (const key in node) {
      if (key === "type" || key === "start" || key === "end") continue;
      visit(node[key]);
    }
  };

  visit(parsed.program);
  if (edits.length === 0) return null;
  edits.sort((a, b) => b.start - a.start);
  let result = code;
  for (const edit of edits)
    result = result.slice(0, edit.start) + edit.text + result.slice(edit.end);
  return result;
}

const REPO_ROOT = NodeURL.fileURLToPath(new URL("../../", import.meta.url));

interface BrandManifest {
  /** Files branded with the identity rules too. */
  readonly identity: ReadonlySet<string>;
  /** `!`-prefixed files the builds leave alone (tests about upstream's own spelling). */
  readonly skip: ReadonlySet<string>;
}
let manifest: BrandManifest | undefined;

/** scripts/lib/fwai-brand-files.txt, as repo-relative paths. */
function brandManifest(): BrandManifest {
  if (manifest) return manifest;
  const identity = new Set<string>();
  const skip = new Set<string>();
  for (const raw of NodeFS.readFileSync(
    NodePath.join(REPO_ROOT, "scripts/lib/fwai-brand-files.txt"),
    "utf8",
  ).split("\n")) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    if (line.startsWith("!")) skip.add(line.slice(1));
    else identity.add(line);
  }
  manifest = { identity, skip };
  return manifest;
}

/** What the builds bundle: web, desktop, server and mobile sources and the workspace packages. */
const BRAND_TRANSFORM_ROOTS = [
  "apps/web/",
  "apps/desktop/src/",
  "apps/server/src/",
  "apps/mobile/src/",
  "packages/",
];

/** Whether the builds brand `relative` (a repo-relative path). */
export const isBrandTransformedPath = (relative: string): boolean =>
  isBrandSourceFile(relative) &&
  BRAND_TRANSFORM_ROOTS.some((root) => relative.startsWith(root)) &&
  !/\/(scripts|test-results)\//.test(relative);

/** Brands one module as the builds do; `filePath` is absolute (a Vite id or a file URL path). */
const TRANSLATION_CATALOG = /^apps\/(?:web|desktop|mobile)\/src\/i18n\/translations\/[^/]+\.json$/;

export function fwaiBrandModule(code: string, filePath: string): string | null {
  const relative = NodePath.relative(REPO_ROOT, filePath.split("?", 1)[0]!)
    .split(NodePath.sep)
    .join("/");
  // GT catalogs are prose: every translation reads fwai, under its upstream key and its alias.
  if (TRANSLATION_CATALOG.test(relative)) {
    const catalog = JSON.parse(code) as Record<string, unknown>;
    const branded = Object.fromEntries(
      Object.entries(catalog).map(([key, value]) => [key, mapJsxText(value, brandTranslation)]),
    );
    const next = JSON.stringify(branded, null, 2);
    return next === JSON.stringify(catalog, null, 2) ? null : next;
  }
  if (!isBrandTransformedPath(relative)) return null;
  const { identity, skip } = brandManifest();
  if (skip.has(relative)) return null;
  return fwaiBrandSource(code, filePath, { identity: identity.has(relative) });
}
