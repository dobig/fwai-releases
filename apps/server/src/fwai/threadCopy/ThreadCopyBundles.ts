import { THREAD_COPY_BUNDLE_ROUTE_PREFIX } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type { PlatformError } from "effect/PlatformError";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type * as Stream from "effect/Stream";

import * as AssetSigner from "../../assets/AssetSigner.ts";
import { base64UrlDecodeUtf8, base64UrlEncode } from "../../auth/utils.ts";
import * as ServerConfig from "../../config.ts";

/** The client downloads right after the export; swept on the next export. */
const THREAD_COPY_BUNDLE_TTL_MS = 5 * 60_000;

const EXPORT_ID = /^[0-9a-f]{32}$/;

const BundleClaims = Schema.Struct({
  version: Schema.Literal(2),
  kind: Schema.Literal("fwai-thread-copy-bundle"),
  exportId: Schema.String.check(Schema.isPattern(EXPORT_ID)),
  /** The session that exported it; only that session may download it. */
  sessionId: Schema.String,
  expiresAt: Schema.Number,
});
const claimsJson = Schema.fromJsonString(BundleClaims);
const decodeClaims = Schema.decodeUnknownOption(claimsJson);
const encodeClaims = Schema.encodeSync(claimsJson);

export class ThreadCopyBundleStoreError extends Schema.TaggedError<ThreadCopyBundleStoreError>()(
  "ThreadCopyBundleStoreError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "The code changes could not be prepared for copying.";
  }
}

/**
 * Bundles a thread copy exported, kept under the state directory until the exporting session
 * downloads them once or the signed URL expires. The URL names only the export; the file lives
 * at a path derived from it.
 */
export class ThreadCopyBundles extends Context.Service<
  ThreadCopyBundles,
  {
    /** Runs `pack` in a fresh directory and keeps the file it names; returns its download URL. */
    readonly create: <A, E>(
      exportId: string,
      sessionId: string,
      pack: (outDir: string) => Effect.Effect<{ readonly file: string; readonly value: A }, E>,
    ) => Effect.Effect<
      { readonly downloadUrl: string; readonly value: A },
      E | ThreadCopyBundleStoreError
    >;
    /**
     * Takes the bundle a download token names for `sessionId`, while the token is valid and the
     * bundle not yet taken. The file is removed when `scope` closes, whether or not the bytes
     * were read.
     */
    readonly take: (
      token: string,
      sessionId: string,
    ) => Effect.Effect<
      {
        readonly sizeBytes: number;
        readonly bytes: Stream.Stream<Uint8Array, PlatformError>;
      } | null,
      never,
      Scope.Scope
    >;
  }
>()("t3/fwai/threadCopy/ThreadCopyBundles") {}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const signer = yield* AssetSigner.AssetSigner;
  const root = path.join(config.stateDir, "fwai-thread-copy");
  const bundlePath = (exportId: string) => path.join(root, `${exportId}.bundle`);
  const takenPath = (exportId: string) => path.join(root, `${exportId}.taken`);
  const storeError = (cause: unknown) => new ThreadCopyBundleStoreError({ cause });

  /** Drops bundles and leftover pack directories past their download window. */
  const sweep = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const names = yield* fileSystem.readDirectory(root).pipe(Effect.orElseSucceed(() => []));
    yield* Effect.forEach(
      names,
      (name) =>
        fileSystem.stat(path.join(root, name)).pipe(
          Effect.flatMap((info) => {
            const modified = Option.getOrUndefined(info.mtime)?.getTime() ?? 0;
            return now - modified > THREAD_COPY_BUNDLE_TTL_MS
              ? fileSystem.remove(path.join(root, name), { recursive: true, force: true })
              : Effect.void;
          }),
          Effect.ignore,
        ),
      { discard: true },
    );
  });

  const create: ThreadCopyBundles["Service"]["create"] = Effect.fn("ThreadCopyBundles.create")(
    function* <A, E>(
      exportId: string,
      sessionId: string,
      pack: (outDir: string) => Effect.Effect<{ readonly file: string; readonly value: A }, E>,
    ) {
      yield* sweep;
      const outDir = path.join(root, exportId);
      yield* fileSystem
        .makeDirectory(outDir, { recursive: true })
        .pipe(Effect.mapError(storeError));
      const packed = yield* pack(outDir).pipe(
        Effect.tap((result) =>
          fileSystem.rename(result.file, bundlePath(exportId)).pipe(Effect.mapError(storeError)),
        ),
        Effect.ensuring(
          fileSystem.remove(outDir, { recursive: true, force: true }).pipe(Effect.ignore),
        ),
      );
      const encoded = base64UrlEncode(
        encodeClaims({
          version: 2,
          kind: "fwai-thread-copy-bundle",
          exportId,
          sessionId,
          expiresAt: (yield* Clock.currentTimeMillis) + THREAD_COPY_BUNDLE_TTL_MS,
        }),
      );
      const signature = yield* signer.sign(encoded).pipe(
        Effect.mapError(storeError),
        Effect.tapError(() =>
          fileSystem.remove(bundlePath(exportId), { force: true }).pipe(Effect.ignore),
        ),
      );
      return {
        downloadUrl: `${THREAD_COPY_BUNDLE_ROUTE_PREFIX}/${encoded}.${signature}`,
        value: packed.value,
      };
    },
  );

  const take: ThreadCopyBundles["Service"]["take"] = Effect.fn("ThreadCopyBundles.take")(
    function* (token, sessionId) {
      const [encoded, signature, extra] = token.split(".");
      if (!encoded || !signature || extra !== undefined) return null;
      const verified = yield* signer
        .verify(encoded, signature)
        .pipe(Effect.orElseSucceed(() => false));
      if (!verified) return null;
      const decoded = yield* Effect.try({
        try: () => base64UrlDecodeUtf8(encoded),
        catch: () => null,
      }).pipe(Effect.orElseSucceed(() => null));
      if (decoded === null) return null;
      const claims = Option.getOrNull(decodeClaims(decoded));
      if (claims === null || claims.sessionId !== sessionId) return null;
      if (claims.expiresAt <= (yield* Clock.currentTimeMillis)) return null;
      // The rename is the one-time claim: a second download, even a concurrent one, finds nothing.
      const taken = takenPath(claims.exportId);
      // Only a successful claim removes the file: a failed one may race a download in flight.
      const claim = yield* Effect.acquireRelease(
        Effect.gen(function* () {
          const claimed = yield* fileSystem.rename(bundlePath(claims.exportId), taken).pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          );
          return claimed ? yield* fileSystem.stat(taken).pipe(Effect.option) : undefined;
        }),
        (info) =>
          info === undefined
            ? Effect.void
            : fileSystem.remove(taken, { force: true }).pipe(Effect.ignore),
      );
      if (claim === undefined || Option.isNone(claim)) return null;
      return { sizeBytes: Number(claim.value.size), bytes: fileSystem.stream(taken) };
    },
  );

  return ThreadCopyBundles.of({ create, take });
});

export const layer = Layer.effect(ThreadCopyBundles, make);
