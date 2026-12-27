// oxlint-disable effecttsgo/node-builtin-import -- Hashes files with node:crypto; Effect has no hash service.
import * as NodeCrypto from "node:crypto";

import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { fail, run } from "./fwai-ota-publisher.ts";

// What the installed mobile app's native code is built from, beyond its JavaScript: a change to any
// of it can leave older builds unable to run the current JavaScript. scripts/lib/fwai-mobile-support.json
// records the hash someone confirmed against the supported builds (docs/fwai/release.md, "Supported builds").

/**
 * Files and directories of this repository, relative to its root: what app.config.ts and
 * fingerprint.config.js read, including the updates certificate an older build checks updates
 * against. The rest of the root native/ is desktop code. Of patches/, only those of the app's
 * native packages count (nativeInputsHash).
 */
export const NATIVE_INPUT_PATHS = [
  "apps/mobile/app.config.ts",
  "apps/mobile/fingerprint.config.js",
  "apps/mobile/fwaiAppVersion.ts",
  "apps/mobile/fwaiUpdatesConfig.ts",
  "apps/mobile/certs",
  "apps/mobile/package.json",
  "apps/mobile/plugins",
  "apps/mobile/modules",
  "apps/mobile/deps",
  "native/apple-speech",
  "patches",
] as const;

/** Paths whose change can change the hash: the files above, and the lockfile's dependencies. */
export const nativeInputsMayChange = (files: ReadonlyArray<string>) =>
  files.some(
    (file) =>
      file === "pnpm-lock.yaml" ||
      NATIVE_INPUT_PATHS.some((input) => file === input || file.startsWith(`${input}/`)),
  );

const PackageJson = Schema.Struct({
  name: Schema.optional(Schema.String),
  version: Schema.optional(Schema.String),
  dependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  devDependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  optionalDependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  peerDependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
});
const decodePackageJson = Schema.decodeUnknownOption(Schema.fromJsonString(PackageJson));

/** Autolinking links a package with any of these at its root. */
const isNativePackage = Effect.fn("isNativePackage")(function* (dir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  for (const marker of ["expo-module.config.json", "react-native.config.js", "ios", "android"]) {
    if (yield* fs.exists(path.join(dir, marker))) return true;
  }
  return (yield* fs.readDirectory(dir)).some((name) => name.endsWith(".podspec"));
});

/**
 * `name@version` of every package apps/mobile installs, directly or not, as resolved in
 * node_modules (the lockfile's versions once installed), split into native packages and the
 * JavaScript-only ones. With `dev`, its own dev dependencies count; its dependencies' never do.
 */
export const mobilePackages = Effect.fn("mobilePackages")(function* (root: string, dev: boolean) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const mobile = path.join(root, "apps/mobile");
  if (!(yield* fs.exists(path.join(mobile, "node_modules")))) {
    return yield* fail(
      `no ${path.join(mobile, "node_modules")}; install dependencies first (scripts/setup-worktree.ts)`,
    );
  }
  const native = new Set<string>();
  const javascript = new Set<string>();
  const seen = new Set<string>();
  /** Node's lookup: <dir>/node_modules/<name>, then each parent's. */
  const resolve = Effect.fn("resolve")(function* (from: string, name: string) {
    for (let dir = from; ; dir = path.dirname(dir)) {
      if (path.basename(dir) !== "node_modules") {
        const candidate = path.join(dir, "node_modules", name, "package.json");
        if (yield* fs.exists(candidate)) return path.dirname(yield* fs.realPath(candidate));
      }
      if (dir === root || path.dirname(dir) === dir) return undefined;
    }
  });
  const stack: Array<{ readonly dir: string; readonly own: boolean }> = [
    { dir: mobile, own: true },
  ];
  for (let next = stack.pop(); next !== undefined; next = stack.pop()) {
    const { dir, own } = next;
    if (seen.has(dir)) continue;
    seen.add(dir);
    const pkg = decodePackageJson(yield* fs.readFileString(path.join(dir, "package.json")));
    if (pkg._tag === "None") continue;
    const { name, version } = pkg.value;
    if (!own && name !== undefined) {
      const each = `${name}@${version ?? "?"}`;
      if (yield* isNativePackage(dir)) native.add(each);
      else javascript.add(each);
    }
    const names = new Set([
      ...Object.keys(pkg.value.dependencies ?? {}),
      ...Object.keys(pkg.value.optionalDependencies ?? {}),
      ...Object.keys(pkg.value.peerDependencies ?? {}),
      ...(own && dev ? Object.keys(pkg.value.devDependencies ?? {}) : []),
    ]);
    for (const dependency of names) {
      const resolved = yield* resolve(dir, dependency);
      if (resolved !== undefined) stack.push({ dir: resolved, own: false });
    }
  }
  return { native: [...native].toSorted(), javascript: [...javascript].toSorted() };
});

/** The native packages apps/mobile installs, its dev dependencies included. */
export const nativeDependencies = (root: string) =>
  mobilePackages(root, true).pipe(Effect.map((packages) => packages.native));

/**
 * The name of the package a pnpm patch file patches, whichever versions it covers:
 * `@scope__name@1.0.0.patch`, `@scope%2Fname@1.0.0.patch` and `@scope__name.patch` all patch
 * `@scope/name`.
 */
export const patchedPackageName = (file: string) => {
  const spec = decodeURIComponent(file.slice("patches/".length, -".patch".length)).replace(
    /^(@[^_/]+)__/u,
    "$1/",
  );
  const at = spec.indexOf("@", 1);
  return at === -1 ? spec : spec.slice(0, at);
};

const packageNameOf = (each: string) => each.slice(0, each.lastIndexOf("@"));

/**
 * The tracked and untracked (not ignored) files under NATIVE_INPUT_PATHS, sorted; of patches/,
 * those of `native` packages.
 */
const nativeInputFiles = Effect.fn("nativeInputFiles")(function* (
  root: string,
  native: ReadonlyArray<string>,
) {
  const listed = yield* run(
    "git",
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ...NATIVE_INPUT_PATHS],
    { cwd: root, capture: true },
  );
  const names = new Set(native.map(packageNameOf));
  return [...new Set(listed.split("\0").filter((file) => file !== ""))]
    .filter((file) => !file.startsWith("patches/") || names.has(patchedPackageName(file)))
    .toSorted();
});

/** sha256 over every native input file's path and content and the native packages. */
export const nativeInputsHash = Effect.fn("nativeInputsHash")(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const hash = NodeCrypto.createHash("sha256");
  const native = yield* nativeDependencies(root);
  for (const file of yield* nativeInputFiles(root, native)) {
    const absolute = path.join(root, file);
    // Deleted but not yet staged.
    if (!(yield* fs.exists(absolute))) continue;
    const content = NodeCrypto.createHash("sha256")
      .update(yield* fs.readFile(absolute))
      .digest("hex");
    hash.update(`file ${file} ${content}\n`);
  }
  for (const dependency of native) hash.update(`package ${dependency}\n`);
  return hash.digest("hex");
});
