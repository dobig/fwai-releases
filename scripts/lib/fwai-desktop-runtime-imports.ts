import * as Effect from "effect/Effect";

/**
 * The workspace code the desktop shell pulls in: every module its sources import, followed
 * through barrels to the files that define the imported names, plus everything those import
 * (type imports too: the shell builds and hands over values of those types). The shell ships
 * this code frozen, so a change to any of it can break a newer web client or server.
 */

/** `undefined`: the whole module (`* as ns`, `export *`, side-effect and dynamic imports). */
type Names = ReadonlyArray<string> | undefined;

interface Reexport {
  readonly specifier: string;
  /** Exported name → name in the target; `undefined` for `export *`. */
  readonly names: ReadonlyMap<string, string> | undefined;
  /** `export * as ns from`. */
  readonly namespace: string | undefined;
}

export interface ModuleShape {
  readonly imports: ReadonlyArray<{ readonly specifier: string; readonly names: Names }>;
  readonly reexports: ReadonlyArray<Reexport>;
  readonly locals: ReadonlySet<string>;
}

const CODE_FILE = /\.[cm]?[jt]sx?$/;
// A clause holds no semicolon or quote, so a match never runs past its own statement.
const STATIC_REFERENCE = /^[ \t]*(import|export)\s+([^;'"]*?)\s*from\s*["']([^"']+)["']/gm;
const SIDE_EFFECT_IMPORT = /^[ \t]*import\s*["']([^"']+)["']/gm;
const DYNAMIC_IMPORT = /\bimport\(\s*["']([^"']+)["']/g;
const LOCAL_DECLARATION =
  /^[ \t]*export\s+(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:const|let|var|function\*?|class|type|interface|enum|namespace)\s+([A-Za-z_$][\w$]*)/gm;
const LOCAL_EXPORT_LIST = /^[ \t]*export\s+(?:type\s+)?\{([^}]*)\}\s*;?[ \t]*$/gm;
const DEFAULT_EXPORT = /^[ \t]*export\s+default\b/m;

const specifierList = (list: string) =>
  list
    .replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, "")
    .split(",")
    .map((part) => part.trim().replace(/^type\s+/, ""))
    .filter((part) => part.length > 0)
    .map((part) => {
      const [name, alias] = part.split(/\s+as\s+/);
      return [name!.trim(), (alias ?? name)!.trim()] as const;
    });

export function parseModule(source: string): ModuleShape {
  const imports: Array<ModuleShape["imports"][number]> = [];
  const reexports: Reexport[] = [];
  const locals = new Set<string>();
  for (const [, kind, rawClause, specifier] of source.matchAll(STATIC_REFERENCE)) {
    const clause = rawClause!.replace(/^type\s+/, "").trim();
    if (kind === "export") {
      const namespace = clause.match(/^\*\s+as\s+([\w$]+)$/)?.[1];
      const list = clause.match(/^\{([^}]*)\}$/)?.[1];
      reexports.push({
        specifier: specifier!,
        namespace,
        names:
          list === undefined
            ? undefined
            : new Map(specifierList(list).map(([name, alias]) => [alias, name])),
      });
      if (namespace !== undefined) locals.add(namespace);
      continue;
    }
    if (clause.includes("*")) {
      imports.push({ specifier: specifier!, names: undefined });
      continue;
    }
    const list = clause.match(/\{([^}]*)\}/)?.[1];
    const names = list === undefined ? [] : specifierList(list).map(([name]) => name);
    if (
      clause
        .replace(/\{[^}]*\}/, "")
        .replace(",", "")
        .trim().length > 0
    )
      names.push("default");
    imports.push({ specifier: specifier!, names });
  }
  for (const pattern of [SIDE_EFFECT_IMPORT, DYNAMIC_IMPORT]) {
    for (const [, specifier] of source.matchAll(pattern)) {
      imports.push({ specifier: specifier!, names: undefined });
    }
  }
  for (const [, name] of source.matchAll(LOCAL_DECLARATION)) locals.add(name!);
  for (const [, list] of source.matchAll(LOCAL_EXPORT_LIST)) {
    for (const [, alias] of specifierList(list!)) locals.add(alias);
  }
  if (DEFAULT_EXPORT.test(source)) locals.add("default");
  return { imports, reexports, locals };
}

function normalizePath(path: string): string {
  const parts: string[] = [];
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return parts.join("/");
}

const dirname = (file: string) => file.slice(0, Math.max(0, file.lastIndexOf("/")));

type ExportTarget =
  | string
  | {
      readonly import?: string | undefined;
      readonly default?: string | undefined;
      readonly types?: string | undefined;
    };

export interface WorkspacePackage {
  readonly dir: string;
  readonly exports: Readonly<Record<string, ExportTarget>>;
}

function exportPath(target: ExportTarget | undefined): string | undefined {
  return typeof target === "string" ? target : (target?.import ?? target?.default ?? target?.types);
}

/** Repo path of a module, `undefined` for packages outside the workspace, `null` when it cannot be found. */
export function resolveSpecifier(
  from: string,
  specifier: string,
  files: ReadonlySet<string>,
  packages: ReadonlyMap<string, WorkspacePackage>,
): string | undefined | null {
  const bare = specifier.split("?")[0]!;
  let base: string;
  if (bare.startsWith(".")) {
    base = normalizePath(`${dirname(from)}/${bare}`);
  } else {
    const name = bare.match(/^(@[^/]+\/[^/]+|[^/]+)/)?.[1];
    const workspacePackage = name === undefined ? undefined : packages.get(name);
    if (workspacePackage === undefined) return undefined;
    const key = `.${bare.slice(name!.length)}`;
    let target = exportPath(workspacePackage.exports[key]);
    if (target === undefined) {
      for (const [pattern, value] of Object.entries(workspacePackage.exports)) {
        const star = pattern.indexOf("*");
        if (star < 0) continue;
        const [prefix, suffix] = [pattern.slice(0, star), pattern.slice(star + 1)];
        if (!key.startsWith(prefix) || !key.endsWith(suffix)) continue;
        target = exportPath(value)?.replace(
          "*",
          key.slice(prefix.length, key.length - suffix.length),
        );
        break;
      }
    }
    if (target === undefined) return null;
    base = normalizePath(`${workspacePackage.dir}/${target}`);
  }
  const candidates = [
    base,
    base.replace(/\.([cm]?)js$/, ".$1ts"),
    base.replace(/\.jsx$/, ".tsx"),
    `${base}.ts`,
    `${base}.tsx`,
    `${base}/index.ts`,
  ];
  return candidates.find((candidate) => files.has(candidate)) ?? null;
}

export const shellImportClosure = Effect.fn("shellImportClosure")(function* <E>(input: {
  readonly files: ReadonlySet<string>;
  readonly packages: ReadonlyMap<string, WorkspacePackage>;
  readonly readText: (file: string) => Effect.Effect<string, E>;
  /** Modules taken whole: the shell's own sources and contract entries it may not import. */
  readonly roots: ReadonlyArray<string>;
}) {
  const shapes = new Map<string, ModuleShape>();
  const included = new Set<string>();
  const importsFollowed = new Set<string>();
  const visitedNames = new Set<string>();
  const unresolved = new Set<string>();

  const shapeOf = Effect.fn("shellImportClosure.shapeOf")(function* (file: string) {
    const cached = shapes.get(file);
    if (cached !== undefined) return cached;
    const shape = CODE_FILE.test(file)
      ? parseModule(yield* input.readText(file))
      : { imports: [], reexports: [], locals: new Set<string>() };
    shapes.set(file, shape);
    return shape;
  });
  const resolve = (from: string, specifier: string) => {
    const target = resolveSpecifier(from, specifier, input.files, input.packages);
    if (target === null) unresolved.add(`${from}: ${specifier}`);
    return target ?? undefined;
  };

  const provides: (file: string, name: string, seen: Set<string>) => Effect.Effect<boolean, E> =
    Effect.fn("shellImportClosure.provides")(function* (file, name, seen) {
      if (seen.has(file)) return false;
      seen.add(file);
      const shape = yield* shapeOf(file);
      if (shape.locals.has(name)) return true;
      for (const reexport of shape.reexports) {
        if (reexport.names?.has(name)) return true;
        if (reexport.names !== undefined || reexport.namespace !== undefined) continue;
        const target = resolve(file, reexport.specifier);
        if (target !== undefined && (yield* provides(target, name, seen))) return true;
      }
      return false;
    });

  const visit: (file: string, names: Names) => Effect.Effect<void, E> = Effect.fn(
    "shellImportClosure.visit",
  )(function* (file, names) {
    included.add(file);
    if (!CODE_FILE.test(file)) return;
    const shape = yield* shapeOf(file);
    if (!importsFollowed.has(file)) {
      importsFollowed.add(file);
      for (const reference of shape.imports) {
        const target = resolve(file, reference.specifier);
        if (target !== undefined) yield* visit(target, reference.names);
      }
    }
    if (names === undefined) {
      if (visitedNames.has(`${file}\0*`)) return;
      visitedNames.add(`${file}\0*`);
      for (const reexport of shape.reexports) {
        const target = resolve(file, reexport.specifier);
        if (target === undefined) continue;
        yield* visit(
          target,
          reexport.names === undefined ? undefined : [...reexport.names.values()],
        );
      }
      return;
    }
    for (const name of names) {
      if (visitedNames.has(`${file}\0${name}`) || visitedNames.has(`${file}\0*`)) continue;
      visitedNames.add(`${file}\0${name}`);
      if (shape.locals.has(name) && !shape.reexports.some((r) => r.namespace === name)) continue;
      let found = false;
      for (const reexport of shape.reexports) {
        const original = reexport.names?.get(name);
        const isNamespace = reexport.namespace === name;
        const isStar = reexport.names === undefined && reexport.namespace === undefined;
        if (original === undefined && !isNamespace && !isStar) continue;
        const target = resolve(file, reexport.specifier);
        if (target === undefined) {
          found = true;
          continue;
        }
        if (isStar && !(yield* provides(target, name, new Set()))) continue;
        yield* visit(target, isNamespace ? undefined : [original ?? name]);
        found = true;
        break;
      }
      if (!found) unresolved.add(`${file}: export ${name}`);
    }
  });

  for (const root of input.roots) yield* visit(root, undefined);
  return { files: [...included].sort(), unresolved: [...unresolved].sort() };
});
