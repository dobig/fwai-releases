import {
  type FwaiCliDownloadSourceKind,
  type FwaiMirroredCliDriver,
  fwaiCliMirrorSupports,
  fwaiMirrorLatestVersionUrl,
  fwaiNpmMirrorLatestUrl,
  normalizeFwaiCliMirrorBase,
  parseFwaiCliMirrorBase,
} from "@t3tools/shared/fwaiCliDownloadSource";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as ServerConfig from "../../config.ts";

/** Bytes per second each download reached; null when it never started. */
export interface FwaiCliDownloadSpeeds {
  readonly claudeOfficial: number | null;
  readonly codexOfficial: number | null;
  readonly mirror: number | null;
}

const OFFICIAL_MIN_BYTES_PER_SECOND = 200 * 1024;
const PROBE_BYTES = 3 * 1024 * 1024;
const PROBE_DEADLINE = "8 seconds";
const VERSION_TIMEOUT = "4 seconds";
const CLAUDE_RELEASES = "https://downloads.claude.ai/claude-code-releases";
const CODEX_CHANNEL = "https://releases.openai.com/codex/channels/latest";
const CODEX_RELEASES = "https://releases.openai.com/codex/releases";

const SourceFile = Schema.fromJsonString(
  Schema.Struct({
    source: Schema.Literals(["official", "mirror"]),
    probedAt: Schema.optional(Schema.String),
    speeds: Schema.optional(Schema.Unknown),
  }),
);
const decodeSourceFile = Schema.decodeUnknownEffect(SourceFile);
const encodeSourceFile = Schema.encodeEffect(SourceFile);
const LatestJson = Schema.Struct({ version: Schema.String });
const CodexChannel = Schema.Struct({ tag_name: Schema.String });

/**
 * Official when both vendors reach the threshold. No answer at all (offline) decides nothing, so a
 * later need measures again instead of recording the mirror for good.
 */
export function chooseFwaiCliDownloadSource(
  speeds: FwaiCliDownloadSpeeds,
): Option.Option<FwaiCliDownloadSourceKind> {
  if (speeds.claudeOfficial === null && speeds.codexOfficial === null && speeds.mirror === null) {
    return Option.none();
  }
  const official = Math.min(speeds.claudeOfficial ?? 0, speeds.codexOfficial ?? 0);
  return Option.some(official >= OFFICIAL_MIN_BYTES_PER_SECOND ? "official" : "mirror");
}

export interface FwaiCliDownloadSourceShape {
  readonly mirrorBase: string;
  /** The known source; when there is none yet, measuring starts in the background. */
  readonly current: Effect.Effect<Option.Option<FwaiCliDownloadSourceKind>>;
  /** The known source, measured first when there is none. */
  readonly resolve: Effect.Effect<FwaiCliDownloadSourceKind>;
  /** Measures again after `failed` did not work; returns the source to use from now on. */
  readonly reprobe: (failed: FwaiCliDownloadSourceKind) => Effect.Effect<FwaiCliDownloadSourceKind>;
  /** Every source the server learns while it runs, starting with the one it knows. */
  readonly changes: Stream.Stream<Option.Option<FwaiCliDownloadSourceKind>>;
  readonly mirrorLatestVersion: (driver: FwaiMirroredCliDriver) => Effect.Effect<string | null>;
  readonly npmMirrorLatestVersion: (packageName: string) => Effect.Effect<string | null>;
}

export class FwaiCliDownloadSource extends Context.Service<
  FwaiCliDownloadSource,
  FwaiCliDownloadSourceShape
>()("t3/fwai/cliDownloadSource/FwaiCliDownloadSource") {}

export interface FwaiCliDownloadSourceOptions {
  /** Tests replace the downloads; the server measures the real ones. */
  readonly measure?: (mirrorBase: string) => Effect.Effect<FwaiCliDownloadSpeeds>;
}

const MirrorBaseConfig = Config.String("T3CODE_FWAI_CLI_MIRROR_BASE").pipe(Config.option);

export const make = Effect.fn("FwaiCliDownloadSource.make")(function* (
  options: FwaiCliDownloadSourceOptions = {},
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const client = yield* HttpClient.HttpClient;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const platform = yield* HostProcess.Platform;
  const arch = yield* HostProcess.Architecture;
  // Reading it takes a process report; on Windows every worker then writes its part at once and
  // dbghelp, not thread-safe, crashes the server.
  const libc = platform === "linux" ? yield* HostProcess.LinuxLibc : undefined;
  const scope = yield* Effect.scope;
  const configuredBase = Option.getOrUndefined(
    yield* MirrorBaseConfig.pipe(Effect.orElseSucceed(() => Option.none())),
  );
  const mirrorBase = normalizeFwaiCliMirrorBase(configuredBase);
  if (configuredBase?.trim() && parseFwaiCliMirrorBase(configuredBase) === null) {
    // The value itself is not logged: credentials in it are one reason it is refused.
    yield* Effect.logWarning("Ignoring T3CODE_FWAI_CLI_MIRROR_BASE: not a plain http(s) URL", {
      mirrorBase,
    });
  }
  const filePath = path.join(stateDir, "fwai", "cli-download-source.json");
  const supported = fwaiCliMirrorSupports(platform, arch);
  const gate = yield* Semaphore.make(1);
  // A result kept only in memory (nothing answered) or one also written to the file. A written one
  // whose file is gone was deleted by hand, which asks for a new measurement.
  const learned = yield* Ref.make<
    Option.Option<{ readonly source: FwaiCliDownloadSourceKind; readonly written: boolean }>
  >(Option.none());
  const published = yield* SubscriptionRef.make<Option.Option<FwaiCliDownloadSourceKind>>(
    Option.none(),
  );
  const measuring = yield* Ref.make(false);

  const fetchText = (url: string) =>
    client.get(url).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap((response) => response.text),
    );
  const fetchLatest = (url: string) =>
    client
      .get(url)
      .pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap(HttpClientResponse.schemaBodyJson(LatestJson)),
      );
  const fetchCodexChannel = client
    .get(CODEX_CHANNEL)
    .pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap(HttpClientResponse.schemaBodyJson(CodexChannel)),
    );
  const versionOrNull = <E>(lookup: Effect.Effect<string, E>) =>
    lookup.pipe(
      Effect.timeoutOption(VERSION_TIMEOUT),
      Effect.map(Option.getOrNull),
      Effect.orElseSucceed(() => null),
    );

  const claudePlatform =
    platform === "win32"
      ? "win32-x64"
      : platform === "linux"
        ? `linux-${arch}${libc === "musl" ? "-musl" : ""}`
        : `darwin-${arch}`;
  const claudeBinary = platform === "win32" ? "claude.exe" : "claude";
  const codexTarget =
    platform === "win32"
      ? "x86_64-pc-windows-msvc"
      : platform === "linux"
        ? "x86_64-unknown-linux-musl"
        : arch === "arm64"
          ? "aarch64-apple-darwin"
          : "x86_64-apple-darwin";

  /** Bytes per second over the first PROBE_BYTES of `url`, or null when no download started. */
  const downloadSpeed = Effect.fn("FwaiCliDownloadSource.downloadSpeed")(function* <E>(
    url: Effect.Effect<string, E>,
  ) {
    const received = yield* Ref.make(0);
    const startedAt = yield* Ref.make<number | null>(null);
    yield* Effect.gen(function* () {
      const response = yield* client.execute(
        HttpClientRequest.get(yield* url).pipe(
          HttpClientRequest.setHeader("range", `bytes=0-${PROBE_BYTES - 1}`),
        ),
      );
      yield* HttpClientResponse.filterStatusOk(response);
      yield* Ref.set(startedAt, yield* Clock.currentTimeMillis);
      yield* Stream.runForEachWhile(response.stream, (chunk) =>
        Ref.updateAndGet(received, (bytes) => bytes + chunk.length).pipe(
          Effect.map((bytes) => bytes < PROBE_BYTES),
        ),
      );
    }).pipe(Effect.scoped, Effect.timeoutOption(PROBE_DEADLINE), Effect.ignore);
    const started = yield* Ref.get(startedAt);
    if (started === null) return null;
    const elapsed = Math.max(1, (yield* Clock.currentTimeMillis) - started);
    return ((yield* Ref.get(received)) * 1000) / elapsed;
  });

  // The binaries the official scripts and the mirror's script download on this machine.
  const measureDownloads = (base: string) =>
    Effect.all(
      {
        claudeOfficial: downloadSpeed(
          fetchText(`${CLAUDE_RELEASES}/stable`).pipe(
            Effect.map(
              (version) => `${CLAUDE_RELEASES}/${version.trim()}/${claudePlatform}/${claudeBinary}`,
            ),
          ),
        ),
        codexOfficial: downloadSpeed(
          fetchCodexChannel.pipe(
            Effect.map(
              (release) =>
                `${CODEX_RELEASES}/${release.tag_name.replace(/^rust-v/u, "")}/codex-package-${codexTarget}.tar.gz`,
            ),
          ),
        ),
        mirror: downloadSpeed(
          fetchLatest(fwaiMirrorLatestVersionUrl("claudeAgent", base)).pipe(
            Effect.map(
              (latest) =>
                `${base}/download/claude-code/${latest.version}/${claudePlatform}/${claudeBinary}`,
            ),
          ),
        ),
      },
      { concurrency: "unbounded" },
    );
  const measure = options.measure ?? measureDownloads;

  const readFile = fileSystem.readFileString(filePath).pipe(
    Effect.flatMap(decodeSourceFile),
    Effect.map((file) => Option.some(file.source)),
    Effect.orElseSucceed(() => Option.none<FwaiCliDownloadSourceKind>()),
  );

  const known = Effect.gen(function* () {
    if (!supported) return Option.some<FwaiCliDownloadSourceKind>("official");
    const file = yield* readFile;
    if (Option.isSome(file)) return file;
    const memory = yield* Ref.get(learned);
    return Option.isSome(memory) && !memory.value.written
      ? Option.some(memory.value.source)
      : Option.none<FwaiCliDownloadSourceKind>();
  });

  const learn = Effect.fn("FwaiCliDownloadSource.learn")(function* (
    source: FwaiCliDownloadSourceKind,
    speeds: FwaiCliDownloadSpeeds | null,
  ) {
    const written =
      speeds !== null &&
      (yield* fileSystem.makeDirectory(path.dirname(filePath), { recursive: true }).pipe(
        Effect.andThen(
          encodeSourceFile({ source, probedAt: DateTime.formatIso(yield* DateTime.now), speeds }),
        ),
        // Written whole then renamed, so `current` (read outside the gate) never sees half a file.
        Effect.flatMap((text) => fileSystem.writeFileString(`${filePath}.tmp`, `${text}\n`)),
        Effect.andThen(fileSystem.rename(`${filePath}.tmp`, filePath)),
        Effect.as(true),
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not record the CLI download source", { cause }).pipe(
            Effect.as(false),
          ),
        ),
      ));
    yield* Ref.set(learned, Option.some({ source, written }));
    yield* SubscriptionRef.set(published, Option.some(source));
    return source;
  });

  /** Measures and records the result; nothing answering keeps `fallback` for this run only. */
  const measureAndLearn = Effect.fn("FwaiCliDownloadSource.measure")(function* (
    fallback: FwaiCliDownloadSourceKind,
  ) {
    const speeds = yield* measure(mirrorBase);
    const chosen = chooseFwaiCliDownloadSource(speeds);
    yield* Effect.logInfo("Measured CLI download sources", { speeds, chosen });
    return Option.isSome(chosen)
      ? yield* learn(chosen.value, speeds)
      : yield* learn(fallback, null);
  });

  const resolve = gate.withPermit(
    Effect.gen(function* () {
      const existing = yield* known;
      if (Option.isSome(existing)) return existing.value;
      return yield* measureAndLearn("official");
    }),
  );

  const current = Effect.gen(function* () {
    const existing = yield* known;
    if (Option.isSome(existing)) return existing;
    const start = yield* Ref.getAndSet(measuring, true);
    if (!start) {
      yield* resolve.pipe(Effect.ensuring(Ref.set(measuring, false)), Effect.forkIn(scope));
    }
    return Option.none<FwaiCliDownloadSourceKind>();
  });

  const reprobe = (failed: FwaiCliDownloadSourceKind) =>
    gate.withPermit(
      Effect.gen(function* () {
        if (!supported) return "official" as const;
        const existing = yield* known;
        // Another failure already measured again, or the file names another source by hand.
        if (Option.isSome(existing) && existing.value !== failed) return existing.value;
        return yield* measureAndLearn(failed);
      }),
    );

  const latestFromJson = (url: string) =>
    versionOrNull(fetchLatest(url).pipe(Effect.map((latest) => latest.version.trim())));

  yield* Effect.logDebug("CLI download source", { filePath, mirrorBase, supported });

  return FwaiCliDownloadSource.of({
    mirrorBase,
    current,
    resolve,
    reprobe: Effect.fn("FwaiCliDownloadSource.reprobe")(function* (failed) {
      return yield* reprobe(failed);
    }),
    // Subscribed before `known` is read, so a source learned in between is not lost.
    changes: SubscriptionRef.changes(published).pipe(
      Stream.zipWithIndex,
      Stream.mapEffect(([value, index]) => (index === 0 ? known : Effect.succeed(value))),
      Stream.changes,
    ),
    mirrorLatestVersion: Effect.fn("FwaiCliDownloadSource.mirrorLatestVersion")(function* (driver) {
      return yield* latestFromJson(fwaiMirrorLatestVersionUrl(driver, mirrorBase));
    }),
    npmMirrorLatestVersion: Effect.fn("FwaiCliDownloadSource.npmMirrorLatestVersion")(
      function* (packageName) {
        return yield* latestFromJson(fwaiNpmMirrorLatestUrl(packageName));
      },
    ),
  });
});

export const layer = Layer.effect(FwaiCliDownloadSource, make());
