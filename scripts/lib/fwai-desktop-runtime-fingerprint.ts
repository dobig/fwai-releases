// oxlint-disable effecttsgo/node-builtin-import -- SHA-256 has no Effect service.
import * as NodeCrypto from "node:crypto";

import { fromYaml } from "@t3tools/shared/schemaYaml";
import { FWAI_DESKTOP_RUNTIME_FORMAT } from "@t3tools/shared/fwaiDesktopRuntime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { isRuntimeExternalCliDependency } from "./cli-external-packages.ts";
import { isDesktopRuntimeExternalDependency } from "./desktop-external-packages.ts";
import { shellImportClosure, type WorkspacePackage } from "./fwai-desktop-runtime-imports.ts";

/**
 * What a web client + local server bundle needs from the installed shell; a change here needs a
 * full release, so ordinary apps/web, apps/server and packages changes must stay out. Files come
 * from `git ls-files` with line endings normalized, so every platform gets the same value.
 */
export const FINGERPRINT_INPUTS = {
  /** The shell: everything in apps/desktop except tests (its package.json without `version`). */
  shell: ["apps/desktop"],
  /**
   * What goes into the package beside the shell: layout, staged node_modules, the hooks preload,
   * and the update signing root the shell is built with (read from disk, outside any import).
   */
  packaging: [
    "scripts/build-desktop-artifact.ts",
    "scripts/lib/cli-external-packages.ts",
    "scripts/lib/desktop-external-packages.ts",
    "scripts/lib/fwai-desktop-server-hooks-pack.ts",
    "scripts/lib/fwai-desktop-hot-update-build.ts",
    "apps/mobile/certs/fwai-updates-root.pem",
  ],
  /**
   * Shell ↔ web client (preload bridge) and shell ↔ server (bootstrap, fds, desktop calls): these
   * entries and every workspace module the shell imports, with their import closure.
   */
  contracts: [
    "packages/contracts/src/ipc.ts",
    "packages/contracts/src/fwai/ipc.ts",
    "packages/contracts/src/desktopBootstrap.ts",
    "packages/contracts/src/desktopBrowser.ts",
    "packages/contracts/src/fwai/desktopBrowser.ts",
    "packages/contracts/src/desktopAppActivation.ts",
    "packages/contracts/src/resourceTelemetry.ts",
    "packages/contracts/src/fwai/desktopCalls.ts",
    "packages/contracts/src/fwai/desktopClientActions.ts",
    "packages/shared/src/desktopBootstrapToken.ts",
    "packages/shared/src/desktopReadinessProof.ts",
    "packages/shared/src/desktopAppControl.ts",
    "packages/shared/src/databaseMigrationLog.ts",
    "packages/shared/src/httpReadiness.ts",
    "packages/shared/src/fwaiDesktopRuntime.ts",
  ],
  /** Native helpers the package ships beside the server (resource monitor, Mutagen, ...). */
  native: ["native"],
  /** Every server migration, upstream's and fwai's. */
  migrations: [
    "apps/server/src/persistence/Migrations.ts",
    "apps/server/src/persistence/Migrations",
    "apps/server/src/persistence/fwai/Migrations.ts",
    "apps/server/src/persistence/fwai/Migrations",
  ],
} as const;

const TEST_FILE =
  /\.test\.[^/]+$|\.testkit\.[^/]+$|TestHarness\.[^/]+$|(^|\/)(__tests__|fixtures)\//;
const CLOUDFLARED_VERSION_FILE = "packages/shared/src/relayClient.ts";

export interface DesktopRuntimeFingerprint {
  readonly format: typeof FWAI_DESKTOP_RUNTIME_FORMAT;
  readonly fingerprint: string;
  readonly version: string;
  readonly parts: {
    readonly shell: string;
    readonly packaging: string;
    readonly contracts: string;
    readonly dependencies: string;
    readonly native: string;
    readonly migrations: string;
  };
}

export class DesktopRuntimeFingerprintError extends Schema.TaggedError<DesktopRuntimeFingerprintError>()(
  "DesktopRuntimeFingerprintError",
  { message: Schema.String },
) {}

const sha256 = (data: string | Uint8Array) =>
  NodeCrypto.createHash("sha256").update(data).digest("hex");

/** Git may check text out with CRLF on Windows. */
export function normalizeLineEndings(bytes: Uint8Array): Uint8Array {
  return Buffer.from(Buffer.from(bytes).toString("latin1").replaceAll("\r\n", "\n"), "latin1");
}

export function isFingerprintedFile(file: string): boolean {
  return !TEST_FILE.test(file);
}

/** Sorted `path sha256` lines; paths are git's (forward slashes, repo relative). */
export function hashFileSet(entries: ReadonlyArray<readonly [string, Uint8Array]>): string {
  const lines = entries
    .map(([file, bytes]) => `${file} ${sha256(normalizeLineEndings(bytes))}\n`)
    .sort();
  return sha256(lines.join(""));
}

/** Plain data built here, so it cannot throw. */
export const canonicalJson = (value: unknown) => JSON.stringify(value);

export function withoutPackageVersion(packageJson: string): string {
  const { version: _version, ...rest } = JSON.parse(packageJson) as Record<string, unknown>;
  return `${JSON.stringify(rest, null, 2)}\n`;
}

const LockSnapshot = Schema.Struct({
  dependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  optionalDependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
});
const LockImporter = Schema.Struct({
  dependencies: Schema.optional(
    Schema.Record(
      Schema.String,
      Schema.Struct({ specifier: Schema.String, version: Schema.String }),
    ),
  ),
});
const Lockfile = Schema.Struct({
  importers: Schema.Record(Schema.String, LockImporter),
  packages: Schema.Record(
    Schema.String,
    Schema.Struct({
      resolution: Schema.optional(Schema.Struct({ integrity: Schema.optional(Schema.String) })),
    }),
  ),
  snapshots: Schema.Record(Schema.String, LockSnapshot),
});
export type Lockfile = typeof Lockfile.Type;
const decodeLockfile = Schema.decodeEffect(fromYaml(Lockfile));
const decodeWorkspacePackage = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      name: Schema.optional(Schema.String),
      exports: Schema.optional(
        Schema.Record(
          Schema.String,
          Schema.Union([
            Schema.String,
            Schema.Struct({
              import: Schema.optional(Schema.String),
              default: Schema.optional(Schema.String),
              types: Schema.optional(Schema.String),
            }),
          ]),
        ),
      ),
    }),
  ),
);
const decodeAllowBuilds = Schema.decodeEffect(
  fromYaml(
    Schema.Struct({ allowBuilds: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)) }),
  ),
);

const IMPORTER_EXTERNALS = [
  ["apps/server", isRuntimeExternalCliDependency],
  ["apps/desktop", isDesktopRuntimeExternalDependency],
] as const;

const packageNameOf = (key: string) => key.slice(0, key.indexOf("@", 1));
const baseKeyOf = (key: string) => (key.includes("(") ? key.slice(0, key.indexOf("(")) : key);

/**
 * The packages staged into the package's node_modules for the server and shell runtime
 * externals, with their locked versions (patch hashes included) and integrity.
 */
export function externalDependencyClosure(lockfile: Lockfile): {
  readonly lines: ReadonlyArray<string>;
  readonly names: ReadonlySet<string>;
} {
  const roots: string[] = [];
  const lines = new Set<string>();
  for (const [importer, isExternal] of IMPORTER_EXTERNALS) {
    const dependencies = lockfile.importers[importer]?.dependencies ?? {};
    for (const [name, entry] of Object.entries(dependencies)) {
      if (!isExternal(name) || entry.version.startsWith("link:")) continue;
      lines.add(`${importer} ${name} ${entry.specifier} ${entry.version}`);
      roots.push(`${name}@${entry.version}`);
    }
  }
  const seen = new Set<string>();
  while (roots.length > 0) {
    const key = roots.pop()!;
    if (seen.has(key)) continue;
    seen.add(key);
    const integrity = lockfile.packages[baseKeyOf(key)]?.resolution?.integrity ?? "";
    lines.add(`${key} ${integrity}`);
    const snapshot = lockfile.snapshots[key];
    for (const [name, version] of Object.entries({
      ...snapshot?.dependencies,
      ...snapshot?.optionalDependencies,
    })) {
      if (!version.startsWith("link:")) roots.push(`${name}@${version}`);
    }
  }
  return { lines: [...lines].sort(), names: new Set([...seen].map(packageNameOf)) };
}

export const computeDesktopRuntimeFingerprint = Effect.fn("computeDesktopRuntimeFingerprint")(
  function* (input: { readonly repoRoot: string; readonly version: string }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const fail = (message: string) => new DesktopRuntimeFingerprintError({ message });
    const readFile = (file: string) =>
      fs
        .readFile(path.join(input.repoRoot, ...file.split("/")))
        .pipe(Effect.mapError(() => fail(`cannot read ${file}`)));
    const readText = (file: string) =>
      readFile(file).pipe(
        Effect.map((bytes) => new TextDecoder().decode(normalizeLineEndings(bytes))),
      );

    const listFiles = Effect.fn("listFingerprintFiles")(function* (
      pathspecs: ReadonlyArray<string>,
    ) {
      const output = yield* spawner
        .string(
          ChildProcess.make("git", ["ls-files", "-z", "--", ...pathspecs], { cwd: input.repoRoot }),
        )
        .pipe(
          Effect.mapError(() => fail("git ls-files failed; the fingerprint needs a git checkout")),
        );
      return output.split("\0").filter((file) => file.length > 0 && isFingerprintedFile(file));
    });
    const hashInputs = Effect.fn("hashFingerprintInputs")(function* (
      pathspecs: ReadonlyArray<string>,
      read: (file: string) => Effect.Effect<Uint8Array, DesktopRuntimeFingerprintError> = readFile,
    ) {
      const files = yield* listFiles(pathspecs);
      if (files.length === 0) return yield* fail(`no tracked files under ${pathspecs.join(", ")}`);
      const entries = yield* Effect.forEach(files, (file) =>
        read(file).pipe(Effect.map((bytes) => [file, bytes] as const)),
      );
      return hashFileSet(entries);
    });

    const tracked = new Set(yield* listFiles(["apps", "packages", "scripts"]));
    const missing = FINGERPRINT_INPUTS.contracts.filter((file) => !tracked.has(file));
    if (missing.length > 0) return yield* fail(`contract files moved: ${missing.join(", ")}`);
    const packages = new Map<string, WorkspacePackage>();
    for (const file of tracked) {
      if (!/^(apps|packages)\/[^/]+\/package\.json$/.test(file)) continue;
      const manifest = yield* decodeWorkspacePackage(yield* readText(file)).pipe(
        Effect.mapError(() => fail(`cannot parse ${file}`)),
      );
      if (manifest.name === undefined) continue;
      packages.set(manifest.name, {
        dir: file.slice(0, -"/package.json".length),
        exports: manifest.exports ?? {},
      });
    }
    const shellSources = [...tracked].filter(
      (file) => file.startsWith("apps/desktop/") && /\.[cm]?[jt]sx?$/.test(file),
    );
    const contractClosure = yield* shellImportClosure({
      files: tracked,
      packages,
      readText,
      roots: [...shellSources, ...FINGERPRINT_INPUTS.contracts],
    });
    if (contractClosure.unresolved.length > 0) {
      return yield* fail(
        `cannot follow the shell's imports: ${contractClosure.unresolved.slice(0, 10).join("; ")}`,
      );
    }
    const contractEntries = yield* Effect.forEach(
      contractClosure.files.filter((file) => !file.startsWith("apps/desktop/")),
      (file) =>
        (file.endsWith("/package.json")
          ? readText(file).pipe(
              Effect.map((text) => new TextEncoder().encode(withoutPackageVersion(text))),
            )
          : readFile(file)
        ).pipe(Effect.map((bytes) => [file, bytes] as const)),
    );

    const lockText = yield* readText("pnpm-lock.yaml");
    // pnpm writes its own install lock as a first document; the project lock is the last one.
    const lockDocument = lockText.split(/^---$/m).findLast((doc) => doc.includes("\nsnapshots:"));
    if (lockDocument === undefined) return yield* fail("pnpm-lock.yaml has no snapshots");
    const lockfile = yield* decodeLockfile(lockDocument).pipe(
      Effect.mapError(() => fail("cannot parse pnpm-lock.yaml")),
    );
    const closure = externalDependencyClosure(lockfile);
    const { allowBuilds = {} } = yield* decodeAllowBuilds(
      yield* readText("pnpm-workspace.yaml"),
    ).pipe(Effect.mapError(() => fail("cannot parse pnpm-workspace.yaml")));
    const cloudflared = (yield* readText(CLOUDFLARED_VERSION_FILE)).match(
      /export const CLOUDFLARED_VERSION = "([^"]+)"/,
    )?.[1];
    if (cloudflared === undefined)
      return yield* fail(`no CLOUDFLARED_VERSION in ${CLOUDFLARED_VERSION_FILE}`);
    const dependencies = sha256(
      canonicalJson({
        closure: closure.lines,
        allowBuilds: Object.entries(allowBuilds)
          .filter(([name]) => closure.names.has(name))
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
        cloudflared,
      }),
    );

    const shell = yield* hashInputs(FINGERPRINT_INPUTS.shell, (file) =>
      file === "apps/desktop/package.json"
        ? readText(file).pipe(
            Effect.map((text) => new TextEncoder().encode(withoutPackageVersion(text))),
          )
        : readFile(file),
    );
    const parts = {
      shell,
      packaging: yield* hashInputs(FINGERPRINT_INPUTS.packaging),
      contracts: hashFileSet(contractEntries),
      dependencies,
      native: yield* hashInputs(FINGERPRINT_INPUTS.native),
      migrations: yield* hashInputs(FINGERPRINT_INPUTS.migrations),
    };
    return {
      format: FWAI_DESKTOP_RUNTIME_FORMAT,
      fingerprint: sha256(
        canonicalJson({ format: FWAI_DESKTOP_RUNTIME_FORMAT, version: input.version, parts }),
      ),
      version: input.version,
      parts,
    } satisfies DesktopRuntimeFingerprint;
  },
);

/** What a full release records about its runtime: one per build, merged into one release asset. */
export interface DesktopRuntimeRecord extends DesktopRuntimeFingerprint {
  readonly commit: string;
}

export const RELEASE_RUNTIME_ASSET = "fwai-desktop-runtime.json";

export const desktopRuntimeBuildRecordName = (version: string, platform: string, arch: string) =>
  `fwai-${version}-runtime-${platform}-${arch}.json`;

export const isDesktopRuntimeBuildRecordName = (name: string) =>
  /^fwai-.+-runtime-[a-z]+-[a-z0-9]+\.json$/.test(name);

export const encodeDesktopRuntimeRecord = (record: DesktopRuntimeRecord) =>
  `${JSON.stringify(record, null, 2)}\n`;
