import * as FwaiProject from "@t3tools/provider-core/server/fwai/fwaiProjectLocalInstall";
import type {
  FwaiProjectLocalInstall,
  FwaiProjectPackageManager,
} from "@t3tools/provider-core/server/fwai/fwaiProjectLocalInstall";
import type { ProviderMaintenanceCommandAction } from "@t3tools/provider-core/server/maintenance";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

/** What the runner reports for a project update it did not finish. */
interface FailureNote {
  /** Replaces the command's own failure when the command itself succeeded. */
  readonly reason: string | null;
  readonly restore: string;
}

const failureNotes = new WeakMap<object, FailureNote>();

/** The runner's failure message, with what the project update found and how it was put back. */
export function fwaiProjectUpdateFailureMessage(result: object, fallback: string): string {
  const note = failureNotes.get(result);
  if (!note) return fallback;
  const failure = note.reason ? `Update failed: ${note.reason}` : fallback;
  return `${failure.replace(/[.\s]*$/, ".")} ${note.restore}`;
}

type Snapshot = ReadonlyMap<string, Uint8Array | null>;

interface RestoreOutcome {
  readonly ok: boolean;
  readonly message: string;
}

export interface ProjectUpdateAttempt<A> {
  readonly result: A;
  /** The command failed and the project is back where it was, so another source can try. */
  readonly retryable: boolean;
}

const START_CHECK_TIMEOUT = Duration.seconds(60);
const DEFAULT_REGISTRY: Record<FwaiProjectPackageManager, string> = {
  npm: "https://registry.npmjs.org",
  pnpm: "https://registry.npmjs.org",
  yarn: "https://registry.yarnpkg.com",
  "yarn-berry": "https://registry.yarnpkg.com",
  bun: "",
};
const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");

const sameBytes = (left: Uint8Array | null | undefined, right: Uint8Array | null | undefined) => {
  if (!left || !right) return left === right || (!left && !right);
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index++) {
    if (left[index] !== right[index]) return false;
  }
  return true;
};
const fileName = (path: string) =>
  path.slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1);
const lastLine = (text: string) =>
  text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .findLast((line) => line.length > 0) ?? null;
const errorText = (error: unknown) =>
  typeof error === "object" && error !== null && "message" in error
    ? String(error.message)
    : String(error);
/** The runner's command results carry their output; a bare exit code has none. */
const outputLine = (result: object) =>
  ["stderr", "stdout"]
    .map((stream) => (stream in result ? lastLine(String(Reflect.get(result, stream))) : null))
    .find((line) => line !== null) ?? null;

/**
 * Runs project updates inside the runner's lock and drain: notes the project's manifests,
 * lockfiles and version first, and puts them back when the update fails or leaves a provider
 * that does not start, before new provider work is let in. None without a filesystem and spawner.
 */
export const makeFwaiProjectLocalUpdater = Effect.gen(function* () {
  const fileSystemService = yield* Effect.serviceOption(FileSystem.FileSystem);
  const spawner = yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner);
  if (Option.isNone(fileSystemService) || Option.isNone(spawner)) return Option.none();
  const fileSystem = fileSystemService.value;
  const services = Context.make(FileSystem.FileSystem, fileSystem).pipe(
    Context.add(ChildProcessSpawner.ChildProcessSpawner, spawner.value),
  );

  const snapshot = (files: ReadonlyArray<string>) =>
    Effect.forEach(files, (file) =>
      fileSystem.readFile(file).pipe(
        Effect.map((bytes): readonly [string, Uint8Array | null] => [file, bytes]),
        Effect.orElseSucceed((): readonly [string, Uint8Array | null] => [file, null]),
      ),
    ).pipe(Effect.map((entries): Snapshot => new Map(entries)));

  const putBack = (file: string, bytes: Uint8Array | null) =>
    bytes === null ? fileSystem.remove(file, { force: true }) : fileSystem.writeFile(file, bytes);

  // A mirror's tarball URLs in the lockfile would pin later installs to the mirror. Each goes back
  // to the registry the lockfile named for that package, else the package manager's default, which
  // npm and Yarn map to the configured registry and bun records as "".
  const rewriteMirrorUrls = Effect.fn("FwaiProjectLocalUpdate.rewriteMirrorUrls")(function* (
    install: FwaiProjectLocalInstall,
    before: Snapshot,
  ) {
    const mirror = install.registry?.replace(/\/+$/, "");
    if (!mirror) return;
    const decoder = new TextDecoder();
    const previous = install.lockfiles
      .map((file) => before.get(file))
      .map((bytes) => (bytes ? decoder.decode(bytes) : ""))
      .join("\n");
    const mirrorUrl = new RegExp(
      `("?)${escapeRegExp(mirror)}/((?:@[^/\\s"'#]+/)?[^/\\s"'#]+)/-/[^\\s"'#]*`,
      "g",
    );
    // Keyed by the whole package name, so `@types/ws` never answers for `ws`.
    const registries = new Map<string, string>();
    for (const match of previous.matchAll(
      /(https?:\/\/[^\s"'#]+?)\/((?:@[^/\s"'#]+\/)?[^/\s"'#@]+)\/-\//g,
    )) {
      if (!registries.has(match[2]!)) registries.set(match[2]!, match[1]!);
    }
    const registryFor = (name: string) =>
      registries.get(name) ?? DEFAULT_REGISTRY[install.packageManager];
    for (const lockfile of install.lockfiles) {
      const text = yield* fileSystem
        .readFileString(lockfile)
        .pipe(Effect.orElseSucceed(() => null));
      if (text === null || !text.includes(mirror)) continue;
      const rewritten = text.replace(mirrorUrl, (url, quote: string, name: string) => {
        const registry = registryFor(name);
        return registry === "" && quote
          ? quote
          : url.replace(mirror, registry || DEFAULT_REGISTRY.npm);
      });
      if (rewritten !== text) yield* fileSystem.writeFileString(lockfile, rewritten);
    }
  });

  const restore = Effect.fn("FwaiProjectLocalUpdate.restore")(function* <
    A extends { readonly exitCode: number | null },
    E,
  >(
    install: FwaiProjectLocalInstall,
    before: Snapshot,
    ours: Snapshot,
    previousVersion: string | null,
    run: (
      command: ProviderMaintenanceCommandAction,
      onProgress: (line: string) => Effect.Effect<void>,
    ) => Effect.Effect<A, E>,
    onProgress: (line: string) => Effect.Effect<void>,
  ): Effect.fn.Return<RestoreOutcome> {
    yield* onProgress("Restoring the previous version");
    const current = yield* snapshot(install.files);
    // Changes made by someone else after the update are kept.
    const changedSince = install.files.filter(
      (file) => !sameBytes(current.get(file), ours.get(file)),
    );
    // Restoring only some files would leave manifests and lockfile out of step.
    if (changedSince.length > 0) {
      return {
        ok: false,
        message: `The previous version was not restored: ${changedSince.map(fileName).join(", ")} changed after the update.`,
      };
    }
    const writes = install.files.filter((file) => !sameBytes(current.get(file), before.get(file)));
    const written = yield* Effect.forEach(writes, (file) =>
      putBack(file, before.get(file) ?? null).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      ),
    );
    const unwritten = writes.filter((_, index) => !written[index]);
    if (unwritten.length > 0) {
      return {
        ok: false,
        message: `Could not restore the previous version: ${unwritten.map(fileName).join(", ")} could not be written.`,
      };
    }
    // A reinstall that cannot run is a failed restore; the update's own failure stays the message.
    const reinstall = yield* run(FwaiProject.restoreAction(install), onProgress).pipe(
      Effect.map((result) => ({ exitCode: result.exitCode, output: outputLine(result) })),
      Effect.catch((error) => Effect.succeed({ exitCode: null, output: errorText(error) })),
    );
    // The reinstall may write download URLs from another registry; the original files stand.
    yield* Effect.forEach(install.lockfiles, (file) =>
      before.has(file)
        ? fileSystem.readFile(file).pipe(
            Effect.orElseSucceed(() => null),
            Effect.flatMap((bytes) =>
              sameBytes(bytes, before.get(file))
                ? Effect.void
                : putBack(file, before.get(file) ?? null),
            ),
            Effect.ignore,
          )
        : Effect.void,
    );
    const version = yield* install.installedVersion;
    if (reinstall.exitCode !== 0 || version !== previousVersion) {
      const reason =
        reinstall.exitCode !== 0
          ? (reinstall.output ?? `exit code ${reinstall.exitCode}`)
          : `${install.packageName} ${version ?? "is missing"}${version ? " is installed" : ""}`;
      return { ok: false, message: `Could not restore the previous version: ${reason}.` };
    }
    return {
      ok: true,
      message: `Restored the previous version${previousVersion ? ` (${previousVersion})` : ""}.`,
    };
  });

  /** One run of a project update, put back unless the provider now runs a newer version. */
  const attempt = Effect.fn("FwaiProjectLocalUpdate.attempt")(function* <
    A extends { readonly exitCode: number | null },
    E,
  >(
    command: ProviderMaintenanceCommandAction & { readonly fwaiProject: FwaiProjectLocalInstall },
    run: (
      command: ProviderMaintenanceCommandAction,
      onProgress: (line: string) => Effect.Effect<void>,
    ) => Effect.Effect<A, E>,
    onProgress: (line: string) => Effect.Effect<void>,
  ): Effect.fn.Return<ProjectUpdateAttempt<A>, E> {
    const install = command.fwaiProject;
    const before = yield* snapshot(install.files);
    const previousVersion = yield* install.installedVersion;
    const result = yield* run(command, onProgress);
    if (result.exitCode !== 0) {
      const restored = yield* restore(
        install,
        before,
        yield* snapshot(install.files),
        previousVersion,
        run,
        onProgress,
      );
      failureNotes.set(result, { reason: null, restore: restored.message });
      return { result, retryable: restored.ok };
    }
    yield* rewriteMirrorUrls(install, before).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not rewrite mirror URLs in the lockfile", { cause }),
      ),
    );
    const ours = yield* snapshot(install.files);
    yield* onProgress("Checking the updated provider");
    const version = yield* install.installedVersion;
    const started =
      version === null
        ? null
        : yield* FwaiProject.runProjectCommand(install.commandPath, ["--version"], {
            cwd: install.root,
            env: install.env,
            timeout: START_CHECK_TIMEOUT,
          }).pipe(Effect.provideContext(services));
    const problem =
      version === null
        ? `${install.packageName} is missing after the update`
        : started?.exitCode !== 0
          ? `${install.packageName} ${version} does not start${
              started
                ? `: ${lastLine(started.stderr) ?? lastLine(started.stdout) ?? `exit code ${started.exitCode}`}`
                : ""
            }`
          : version === previousVersion
            ? `${install.packageName} is still ${version} after the update`
            : null;
    if (problem === null) return { result, retryable: false };
    const restored = yield* restore(install, before, ours, previousVersion, run, onProgress);
    const failed = { ...result, exitCode: null };
    failureNotes.set(failed, { reason: problem, restore: restored.message });
    return { result: failed, retryable: false };
  });

  return Option.some({ attempt });
});
