import {
  FWAI_DESKTOP_RUNTIME_FORMAT,
  FWAI_DESKTOP_RUNTIME_MANIFEST_FILE,
  FwaiDesktopRuntimeManifest,
} from "@t3tools/shared/fwaiDesktopRuntime";
import {
  type FwaiDesktopUpdateAsset,
  type FwaiDesktopUpdateBundle,
  type FwaiDesktopUpdateFile,
  FwaiDesktopUpdateManifest,
  FwaiDesktopUpdateResponse,
  fwaiDesktopUpdateAssetUrl,
  fwaiDesktopUpdateDownloads,
  fwaiDesktopUpdateSha256,
} from "@t3tools/shared/fwaiDesktopUpdate";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import { HOT_UPDATE_DOWNLOADS_DIR, HOT_UPDATE_RESPONSE_FILE } from "./hotUpdateRecord.ts";
import { bundleFilePath } from "./hotUpdateVerify.ts";

export class FwaiHotUpdateError extends Schema.TaggedError<FwaiHotUpdateError>()(
  "FwaiHotUpdateError",
  { reason: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return `Hot update failed: ${this.reason}`;
  }
}

const failWith = (reason: string) => (cause: unknown) => new FwaiHotUpdateError({ reason, cause });

/** The signed manifest's text, or none when nothing is published for this runtime (204). */
export const fetchManifest = Effect.fn("desktop.fwaiHotUpdate.fetchManifest")(function* (
  url: string,
) {
  const client = yield* HttpClient.HttpClient;
  const response = yield* (
    client
      .execute(
        HttpClientRequest.get(url).pipe(HttpClientRequest.setHeader("cache-control", "no-cache")),
      )
      // Once more on a dropped connection, as a kept-alive socket the site already closed.
      .pipe(
        Effect.retry({ times: 1 }),
        Effect.mapError(failWith("the update site cannot be reached")),
      )
  );
  if (response.status === 204) return Option.none<string>();
  if (response.status !== 200) {
    return yield* new FwaiHotUpdateError({ reason: `the update site answered ${response.status}` });
  }
  return Option.some(
    yield* response.text.pipe(Effect.mapError(failWith("the manifest did not arrive"))),
  );
});

const decodeResponse = Schema.decodeUnknownOption(Schema.fromJsonString(FwaiDesktopUpdateResponse));
const decodeManifest = Schema.decodeUnknownOption(Schema.fromJsonString(FwaiDesktopUpdateManifest));
const encodeRuntimeManifest = Schema.encodeEffect(
  Schema.fromJsonString(FwaiDesktopRuntimeManifest),
);

/** The files an installed bundle names, by content; checked again when copied. */
const installedFiles = Effect.fn("desktop.fwaiHotUpdate.installedFiles")(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const text = yield* fs
    .readFileString(path.join(root, HOT_UPDATE_RESPONSE_FILE))
    .pipe(Effect.orElseSucceed(() => ""));
  const manifest = Option.getOrUndefined(
    Option.flatMap(decodeResponse(text), (response) => decodeManifest(response.manifest)),
  );
  return manifest?.type === "update" ? manifest.files : [];
});

/** Bytes of a regular file (never a link) of exactly `size`, if they hash to `sha256`. */
const readVerified = Effect.fn("desktop.fwaiHotUpdate.readVerified")(function* (
  file: string,
  size: number,
  sha256: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const info = yield* fs.lstat(file).pipe(Effect.option);
  if (Option.isNone(info) || info.value.type !== "File" || Number(info.value.size) !== size) {
    return undefined;
  }
  const bytes = yield* fs.readFile(file).pipe(Effect.option);
  return Option.isSome(bytes) && fwaiDesktopUpdateSha256(bytes.value) === sha256
    ? bytes.value
    : undefined;
});

export interface InstallInput {
  readonly runtimeDir: string;
  /** The package's server root; its `apps/server/dist` is the built-in bundle. */
  readonly builtinRoot: string;
  /** Installed bundles whose files can be reused. */
  readonly installedIds: ReadonlyArray<string>;
  readonly origin: string | undefined;
  readonly manifest: FwaiDesktopUpdateBundle;
  readonly response: string;
  readonly onProgress: (downloaded: number, total: number) => Effect.Effect<void>;
}

/**
 * Downloads one asset into `downloads/`, continuing a `.part` left by an interrupted run, and
 * keeps it only once its size and SHA-256 are the manifest's.
 */
const downloadAsset = Effect.fn("desktop.fwaiHotUpdate.downloadAsset")(function* (
  asset: FwaiDesktopUpdateAsset,
  input: {
    readonly dir: string;
    readonly origin: string | undefined;
    readonly onBytes: (n: number) => Effect.Effect<void>;
  },
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const client = yield* HttpClient.HttpClient;
  const final = path.join(input.dir, asset.name);
  if ((yield* readVerified(final, asset.size, asset.sha256)) !== undefined) {
    yield* input.onBytes(asset.size);
    return final;
  }
  yield* fs.remove(final, { force: true }).pipe(Effect.ignore);
  const part = `${final}.part`;
  let offset = yield* fs.stat(part).pipe(
    Effect.map((info) => Number(info.size)),
    Effect.orElseSucceed(() => 0),
  );
  if (offset > asset.size) {
    yield* fs.remove(part, { force: true });
    offset = 0;
  }
  if (offset < asset.size) {
    const request = HttpClientRequest.get(fwaiDesktopUpdateAssetUrl(asset.name, input.origin)).pipe(
      HttpClientRequest.setHeader("accept-encoding", "identity"),
      offset > 0 ? HttpClientRequest.setHeader("range", `bytes=${offset}-`) : (request) => request,
    );
    const response = yield* client
      .execute(request)
      .pipe(
        Effect.retry({ times: 1 }),
        Effect.mapError(failWith("the update site cannot be reached")),
      );
    const resumed =
      response.status === 206 &&
      (response.headers["content-range"] ?? "").startsWith(`bytes ${offset}-`);
    if (!resumed && response.status !== 200) {
      // A range the site no longer serves starts over on the next check.
      yield* fs.remove(part, { force: true });
      return yield* new FwaiHotUpdateError({
        reason: `${asset.name}: the update site answered ${response.status}`,
      });
    }
    if (offset > 0) yield* input.onBytes(resumed ? offset : 0);
    yield* response.stream.pipe(
      Stream.mapError(failWith("the download was interrupted")),
      Stream.tap((chunk) => input.onBytes(chunk.length)),
      Stream.run(fs.sink(part, { flag: resumed ? "a" : "w" })),
      Effect.catchTags({
        PlatformError: (error) => Effect.fail(failWith("the download could not be saved")(error)),
      }),
    );
  } else {
    yield* input.onBytes(offset);
  }
  if ((yield* readVerified(part, asset.size, asset.sha256)) === undefined) {
    yield* fs.remove(part, { force: true });
    return yield* new FwaiHotUpdateError({ reason: `${asset.name} is not the signed file` });
  }
  yield* fs.rename(part, final);
  return final;
});

/**
 * Builds the bundle a manifest names in `<id>.staging`, from files this app already has (another
 * installed bundle, or the package) and the assets holding the rest, checks every file against
 * the signed SHA-256, then moves it into place as `<id>`. Nothing the running app or the next
 * launch uses changes; switching to it is the caller's.
 */
export const installBundle = Effect.fn("desktop.fwaiHotUpdate.installBundle")(function* (
  input: InstallInput,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { manifest } = input;
  const staging = path.join(input.runtimeDir, `${manifest.id}.staging`);
  const target = path.join(input.runtimeDir, manifest.id);
  const downloadsDir = path.join(input.runtimeDir, HOT_UPDATE_DOWNLOADS_DIR);
  const ioError = failWith("the update could not be written");

  // Where each needed file can be copied from without downloading it.
  const local = new Map<string, string>();
  for (const id of input.installedIds) {
    const root = path.join(input.runtimeDir, id);
    for (const file of yield* installedFiles(root)) {
      const source = bundleFilePath(path, root, file.path);
      if (source !== undefined && !local.has(file.sha256)) local.set(file.sha256, source);
    }
  }
  for (const file of manifest.files) {
    if (local.has(file.sha256)) continue;
    const builtin = bundleFilePath(path, input.builtinRoot, file.path);
    if (builtin !== undefined && (yield* readVerified(builtin, file.size, file.sha256))) {
      local.set(file.sha256, builtin);
    }
  }

  const downloads = fwaiDesktopUpdateDownloads(manifest, (sha256) => local.has(sha256));
  const total = downloads.reduce((sum, asset) => sum + asset.size, 0);
  let downloaded = 0;
  yield* input.onProgress(0, total);
  yield* fs.makeDirectory(downloadsDir, { recursive: true }).pipe(Effect.mapError(ioError));
  const assetFiles = new Map<string, string>();
  for (const asset of downloads) {
    assetFiles.set(
      asset.name,
      yield* downloadAsset(asset, {
        dir: downloadsDir,
        origin: input.origin,
        onBytes: (bytes) => {
          downloaded += bytes;
          return input.onProgress(downloaded, total);
        },
      }).pipe(Effect.catchTags({ PlatformError: (error) => Effect.fail(ioError(error)) })),
    );
  }

  const write = Effect.fn("desktop.fwaiHotUpdate.writeFile")(function* (
    file: FwaiDesktopUpdateFile,
    bytes: Uint8Array,
  ) {
    const destination = bundleFilePath(path, staging, file.path);
    if (destination === undefined) {
      return yield* new FwaiHotUpdateError({ reason: `${file.path} is outside the bundle` });
    }
    if (bytes.length !== file.size || fwaiDesktopUpdateSha256(bytes) !== file.sha256) {
      return yield* new FwaiHotUpdateError({ reason: `${file.path} is not the signed file` });
    }
    yield* fs.makeDirectory(path.dirname(destination), { recursive: true });
    yield* fs.writeFile(destination, bytes, { flag: "wx" });
  });

  yield* Effect.gen(function* () {
    yield* fs.remove(staging, { recursive: true, force: true });
    yield* fs.makeDirectory(staging, { recursive: true });
    const fromAssets = new Map<string, Array<FwaiDesktopUpdateFile>>();
    for (const file of manifest.files) {
      const source = local.get(file.sha256);
      const bytes =
        source === undefined ? undefined : yield* readVerified(source, file.size, file.sha256);
      if (bytes !== undefined) {
        yield* write(file, bytes);
        continue;
      }
      fromAssets.set(file.asset, [...(fromAssets.get(file.asset) ?? []), file]);
    }
    for (const [name, files] of fromAssets) {
      const assetFile = assetFiles.get(name);
      if (assetFile === undefined) {
        // A local copy changed after it was counted; the next check downloads it.
        return yield* new FwaiHotUpdateError({ reason: `${name} was not downloaded` });
      }
      const bytes = yield* fs.readFile(assetFile);
      for (const file of files) {
        yield* write(file, bytes.subarray(file.offset, file.offset + file.size));
      }
    }
    yield* fs.writeFileString(
      path.join(staging, FWAI_DESKTOP_RUNTIME_MANIFEST_FILE),
      `${yield* encodeRuntimeManifest({
        format: FWAI_DESKTOP_RUNTIME_FORMAT,
        fingerprint: manifest.runtimeVersion,
        version: manifest.version,
        commit: manifest.commit,
      })}\n`,
    );
    yield* fs.writeFileString(path.join(staging, HOT_UPDATE_RESPONSE_FILE), input.response);
    yield* fs.remove(target, { recursive: true, force: true });
    yield* fs.rename(staging, target);
  }).pipe(
    Effect.catchTags({
      PlatformError: (error) => Effect.fail(ioError(error)),
      SchemaError: (error) => Effect.fail(ioError(error)),
    }),
    Effect.onError(() => fs.remove(staging, { recursive: true, force: true }).pipe(Effect.ignore)),
  );
  yield* fs.remove(downloadsDir, { recursive: true, force: true }).pipe(Effect.ignore);
  return target;
});
