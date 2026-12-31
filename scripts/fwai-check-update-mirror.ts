#!/usr/bin/env node
// Read-only release check: fwaii.com must list every update file of a GitHub release (Mac zip,
// Windows exe, Linux AppImage, their blockmaps) in latest.json `updates` with GitHub's size and
// answer a Range request for it. Exits 1 on a mirror problem, 2 when a source is unreadable.
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  decodeFwaiDesktopUpdateMirrorIndex,
  FWAI_DESKTOP_UPDATE_MIRROR_BASE,
  fwaiDesktopUpdateMirrorFileUrl,
  fwaiDesktopUpdateMirrorIndexUrl,
} from "@t3tools/shared/fwaiDesktopUpdateMirror";
import * as Cause from "effect/Cause";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Argument, Command, Flag } from "effect/cli";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";

export const UPDATE_MANIFESTS = [
  "latest.yml",
  "latest-mac.yml",
  "latest-linux.yml",
  "latest-linux-arm64.yml",
] as const;
const UPDATE_FILE = /\.(?:zip|exe|AppImage)$/;

/** Exit code when the mirror lacks a file or differs from GitHub. */
const MIRROR_PROBLEM_EXIT_CODE = 1;
/** Exit code when GitHub or latest.json cannot be read, or the command line is wrong. */
const SOURCE_ERROR_EXIT_CODE = 2;
const REQUEST_TIMEOUT = "30 seconds";

export interface MirrorCheckSources {
  /** Release downloads, `<base>v<version>/<file>`. */
  readonly githubDownloadBase: string;
  /** The repository's REST API, `<base>releases/...`. */
  readonly githubApiBase: string;
  readonly mirrorBase: string;
}

export const DEFAULT_SOURCES: MirrorCheckSources = {
  githubDownloadBase: "https://github.com/dobig/fwai-releases/releases/download/",
  githubApiBase: "https://api.github.com/repos/dobig/fwai-releases/",
  mirrorBase: FWAI_DESKTOP_UPDATE_MIRROR_BASE,
};

export class MirrorCheckSourceError extends Schema.TaggedError<MirrorCheckSourceError>()(
  "MirrorCheckSourceError",
  { url: Schema.String, reason: Schema.String },
) {
  override get message(): string {
    return `${this.url}: ${this.reason}`;
  }
}

const GitHubRelease = Schema.Struct({
  tag_name: Schema.String,
  assets: Schema.Array(Schema.Struct({ name: Schema.String, size: Schema.Number })),
});
const decodeGitHubRelease = Schema.decodeUnknownEffect(Schema.fromJsonString(GitHubRelease));

/** `url` and `size` of each `files` entry of an electron-builder update manifest. */
export function manifestFiles(yaml: string): Array<{ name: string; size: number }> {
  const files: Array<{ name: string; size: number }> = [];
  let current: { name: string; size: number } | null = null;
  for (const line of yaml.split("\n")) {
    const url = /^\s+- url: ['"]?([^'"]+?)['"]?\s*$/.exec(line);
    if (url !== null) {
      current = { name: url[1]!, size: Number.NaN };
      files.push(current);
      continue;
    }
    const size = /^\s+size: (\d+)\s*$/.exec(line);
    if (size !== null && current !== null) current.size = Number(size[1]);
    if (/^\S/.test(line)) current = null;
  }
  return files;
}

const readText = Effect.fn("fwaiCheckUpdateMirror.readText")(function* (
  url: string,
  accept: string,
) {
  const client = yield* HttpClient.HttpClient;
  return yield* client.get(url, { headers: { accept } }).pipe(
    Effect.mapError(
      (error) => new MirrorCheckSourceError({ url, reason: `request failed (${error.message})` }),
    ),
    Effect.flatMap((response) =>
      response.status < 200 || response.status >= 300
        ? Effect.fail(new MirrorCheckSourceError({ url, reason: `answered ${response.status}` }))
        : response.text.pipe(
            Effect.mapError(
              (error) =>
                new MirrorCheckSourceError({ url, reason: `body unreadable (${error.message})` }),
            ),
          ),
    ),
    Effect.timeoutOrElse({
      duration: REQUEST_TIMEOUT,
      orElse: () =>
        Effect.fail(
          new MirrorCheckSourceError({ url, reason: `no answer within ${REQUEST_TIMEOUT}` }),
        ),
    }),
  );
});

/** The problem with `name` on fwaii.com, from one `bytes=0-0` request; null when it has it. */
const checkMirroredFile = Effect.fn("fwaiCheckUpdateMirror.checkMirroredFile")(function* (
  url: string,
  name: string,
  size: number,
) {
  // withScope: leaving the scope aborts the body, so a site that ignores Range is not downloaded.
  const client = HttpClient.withScope(yield* HttpClient.HttpClient);
  return yield* client
    .execute(HttpClientRequest.get(url).pipe(HttpClientRequest.setHeader("range", "bytes=0-0")))
    .pipe(
      Effect.map((response) => {
        if (response.status === 404) return `${name}: not found on fwaii.com`;
        if (response.status !== 206) {
          return `${name}: Range request answered ${response.status}, not 206`;
        }
        const total = /^bytes 0-0\/(\d+)$/.exec(response.headers["content-range"] ?? "")?.[1];
        if (total === undefined) return `${name}: Range answer has no usable Content-Range`;
        if (Number(total) !== size)
          return `${name}: fwaii.com has ${total} bytes, GitHub has ${size}`;
        return null;
      }),
      Effect.catch((error) => Effect.succeed(`${name}: request failed (${error.message})`)),
      Effect.timeoutOrElse({
        duration: REQUEST_TIMEOUT,
        orElse: () => Effect.succeed(`${name}: no answer within ${REQUEST_TIMEOUT}`),
      }),
      Effect.scoped,
    );
});

export interface MirrorCheckResult {
  readonly version: string;
  readonly checked: ReadonlyArray<string>;
  readonly problems: ReadonlyArray<string>;
}

export const checkUpdateMirror = Effect.fn("fwaiCheckUpdateMirror.checkUpdateMirror")(function* (
  requestedVersion: string | undefined,
  sources: MirrorCheckSources = DEFAULT_SOURCES,
) {
  const releaseUrl = new URL(
    requestedVersion === undefined ? "releases/latest" : `releases/tags/v${requestedVersion}`,
    sources.githubApiBase,
  ).href;
  const release = yield* readText(releaseUrl, "application/vnd.github+json").pipe(
    Effect.flatMap(decodeGitHubRelease),
    Effect.mapError((error) =>
      error._tag === "MirrorCheckSourceError"
        ? error
        : new MirrorCheckSourceError({ url: releaseUrl, reason: "not a GitHub release" }),
    ),
  );
  const version = release.tag_name.replace(/^v/, "");
  const assets = new Map(release.assets.map((asset) => [asset.name, asset.size]));

  const expected = new Map<string, number>();
  for (const manifest of UPDATE_MANIFESTS) {
    if (!assets.has(manifest)) continue;
    const text = yield* readText(
      new URL(`v${version}/${manifest}`, sources.githubDownloadBase).href,
      "*/*",
    );
    for (const file of manifestFiles(text)) {
      if (!UPDATE_FILE.test(file.name)) continue;
      expected.set(file.name, file.size);
      const blockmap = `${file.name}.blockmap`;
      const blockmapSize = assets.get(blockmap);
      if (blockmapSize !== undefined) expected.set(blockmap, blockmapSize);
    }
  }
  if (expected.size === 0) {
    return yield* new MirrorCheckSourceError({
      url: releaseUrl,
      reason: `v${version} has no update manifests on GitHub`,
    });
  }

  const problems: Array<string> = [];
  const index = decodeFwaiDesktopUpdateMirrorIndex(
    yield* readText(fwaiDesktopUpdateMirrorIndexUrl(sources.mirrorBase), "application/json"),
  );
  if (index === null) problems.push("latest.json: not a valid mirror index");
  else if (index.version !== version)
    problems.push(`latest.json: lists ${index.version}, not ${version}`);
  else if (index.updates === null) problems.push("latest.json: has no updates field");

  for (const [name, size] of expected) {
    const listed = index?.updates?.get(name);
    if (index?.updates != null && listed === undefined)
      problems.push(`${name}: missing from latest.json updates`);
    else if (listed !== undefined && listed !== size) {
      problems.push(`${name}: latest.json lists ${listed} bytes, GitHub has ${size}`);
    }
    const problem = yield* checkMirroredFile(
      fwaiDesktopUpdateMirrorFileUrl(version, name, sources.mirrorBase),
      name,
      size,
    );
    if (problem !== null) problems.push(problem);
  }
  return { version, checked: [...expected.keys()], problems } satisfies MirrorCheckResult;
});

const setExitCode = (code: number) =>
  Effect.sync(() => {
    process.exitCode = code;
  });

const report = (result: MirrorCheckResult) =>
  result.problems.length === 0
    ? Console.log(`fwaii.com mirrors v${result.version}: ${result.checked.join(", ")}`)
    : Effect.forEach(result.problems, (problem) => Console.error(`✗ ${problem}`)).pipe(
        Effect.andThen(
          Console.error(`fwaii.com does not mirror v${result.version}'s update files correctly.`),
        ),
        Effect.andThen(setExitCode(MIRROR_PROBLEM_EXIT_CODE)),
      );

const baseFlag = (name: string, description: string, fallback: string) =>
  Flag.String(name).pipe(Flag.withDescription(description), Flag.withDefault(fallback));

export const checkUpdateMirrorCommand = Command.make(
  "fwai-check-update-mirror",
  {
    version: Argument.String("version").pipe(
      Argument.withDescription("Release to check, with or without the v; default the latest."),
      Argument.optional,
    ),
    githubDownloadBase: baseFlag(
      "github-download-base",
      "Release downloads, <base>v<version>/<file>.",
      DEFAULT_SOURCES.githubDownloadBase,
    ),
    githubApiBase: baseFlag(
      "github-api-base",
      "The release repository's REST API, <base>releases/....",
      DEFAULT_SOURCES.githubApiBase,
    ),
    mirrorBase: baseFlag(
      "mirror-base",
      "Where fwaii.com serves latest.json and v<version>/<file>.",
      DEFAULT_SOURCES.mirrorBase,
    ),
  },
  ({ version, ...sources }) =>
    checkUpdateMirror(
      Option.getOrUndefined(Option.map(version, (value) => value.replace(/^v/, ""))),
      sources,
    ).pipe(
      Effect.flatMap(report),
      // exitCode, not a failed exit: runMain would print a trace and exit 1, the mirror's code.
      Effect.catchCause((cause) => {
        const error = Cause.squash(cause);
        return Console.error(error instanceof Error ? error.message : String(error)).pipe(
          Effect.andThen(setExitCode(SOURCE_ERROR_EXIT_CODE)),
        );
      }),
    ),
).pipe(Command.withDescription("Check that fwaii.com mirrors a desktop release's update files."));

if (import.meta.main) {
  Command.run(checkUpdateMirrorCommand, { version: "0.0.0" }).pipe(
    // A command line it cannot parse: effect/cli has printed why.
    Effect.catchCause(() => setExitCode(SOURCE_ERROR_EXIT_CODE)),
    Effect.provide(Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer)),
    NodeRuntime.runMain,
  );
}
