import {
  decodeFwaiDesktopUpdateMirrorIndex,
  FWAI_DESKTOP_UPDATE_MIRROR_BASE,
  type FwaiDesktopUpdateMirrorIndex,
  fwaiDesktopUpdateMirrorFileUrl,
  fwaiDesktopUpdateMirrorIndexUrl,
} from "@t3tools/shared/fwaiDesktopUpdateMirror";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type { AppUpdater } from "electron-updater";
import { getNetSession } from "electron-updater/out/electronHttpExecutor.js";

import * as DesktopObservability from "../../app/DesktopObservability.ts";
import {
  downloadMirrorFirst,
  type TransferWatch,
  watchMirrorTransfer,
  type UpdateCancellation,
  type UpdateDownloadProgress,
  UPDATE_MIRROR_LIMITS,
  type UpdateSourceDeps,
} from "./mirrorDownload.ts";

/** The one feed the mirror copies: the stable releases app-update.yml names. */
const RELEASE_FEED = { provider: "github", owner: "dobig", repo: "fwai-releases" } as const;

interface ResolvedFile {
  readonly url: URL;
  readonly info: { readonly url: string; readonly size?: number; readonly sha512?: string };
}

interface UpdaterProvider {
  readonly options?: {
    readonly provider?: string;
    readonly owner?: string;
    readonly repo?: string;
    readonly private?: boolean | null;
    readonly token?: string | null;
  };
  resolveFiles(info: unknown): Array<ResolvedFile>;
}

interface ExecutorDownloadOptions {
  readonly cancellationToken: UpdateCancellation;
  readonly sha512?: string | null;
  readonly onProgress?: (progress: UpdateDownloadProgress) => void;
}

type ExecutorDownload = (
  url: URL,
  destination: string,
  options: ExecutorDownloadOptions,
) => Promise<string>;

interface ExecutorRequest {
  abort(): void;
  emit(event: "error", error: Error): boolean;
  once(event: "close", listener: () => void): unknown;
}

interface ExecutorResponse {
  on(event: "data", listener: (chunk: { readonly length: number }) => void): unknown;
}

type CreateRequest = (
  options: {
    readonly protocol?: string | null;
    readonly hostname?: string | null;
    readonly port?: string | number | null;
    readonly path?: string | null;
  },
  callback: (response: ExecutorResponse) => void,
) => ExecutorRequest;

/** electron-updater state this reads; private or protected in its typings. */
interface UpdaterInternals {
  updateInfoAndProvider: {
    readonly info: { readonly version: string };
    provider: UpdaterProvider;
  } | null;
  readonly downloadPromise: Promise<Array<string>> | null;
  readonly httpExecutor: { download: ExecutorDownload; createRequest: CreateRequest };
  readonly allowPrerelease: boolean;
  readonly channel: string | null;
  readonly logger: { info(message?: unknown): void } | null;
}

interface MirroredFile {
  readonly name: string;
  readonly githubUrl: string;
  readonly mirrorUrl: string;
  readonly size: number;
  readonly sha512: string;
}

export interface UpdateSourceOptions extends UpdateSourceDeps {
  readonly mirrorBase: string;
}

const isStableVersion = (version: string) => /^[^-+]+(?:\+.*)?$/.test(version);

const isReleaseFeed = (provider: UpdaterProvider) => {
  const options = provider.options;
  return (
    options?.provider === RELEASE_FEED.provider &&
    options.owner === RELEASE_FEED.owner &&
    options.repo === RELEASE_FEED.repo &&
    options.private !== true &&
    options.token == null
  );
};

const fileName = (url: URL) =>
  decodeURIComponent(url.pathname.slice(url.pathname.lastIndexOf("/") + 1));

async function readMirrorIndex(
  options: UpdateSourceOptions,
): Promise<FwaiDesktopUpdateMirrorIndex | null> {
  const controller = new AbortController();
  const deadline = options.clock.setTimeout(
    () => controller.abort(),
    options.limits.indexTimeoutMs,
  );
  try {
    const response = await options.fetch(fwaiDesktopUpdateMirrorIndexUrl(options.mirrorBase), {
      headers: { accept: "application/json" },
      signal: controller.signal,
      credentials: "omit",
      cache: "no-store",
      redirect: "follow",
    });
    if (response.status !== 200) return null;
    return decodeFwaiDesktopUpdateMirrorIndex(await response.text());
  } catch {
    return null;
  } finally {
    options.clock.clearTimeout(deadline);
  }
}

interface MirrorPlan {
  /** The files fwaii.com has, by GitHub URL. */
  readonly mirrored: Map<string, MirroredFile>;
  /** Why each other file comes from GitHub, by GitHub URL. */
  readonly githubReasons: Map<string, string>;
}

/**
 * The files of this download that fwaii.com has. Null, so GitHub only, unless the offer is a
 * stable release from the release feed and latest.json lists that version and a file under its
 * GitHub name with the manifest's size.
 */
async function planMirror(
  updater: UpdaterInternals,
  options: UpdateSourceOptions,
): Promise<MirrorPlan | null> {
  const offer = updater.updateInfoAndProvider;
  if (
    offer === null ||
    !isReleaseFeed(offer.provider) ||
    updater.allowPrerelease ||
    (updater.channel ?? "latest") !== "latest" ||
    !isStableVersion(offer.info.version)
  ) {
    return null;
  }
  const { version } = offer.info;
  const index = await readMirrorIndex(options);
  const skip = (reason: string) => {
    options.log(`using GitHub for ${version}: ${reason}`);
    return null;
  };
  if (index === null) return skip("fwaii.com latest.json unavailable");
  if (index.version !== version) return skip(`fwaii.com latest.json is for ${index.version}`);
  if (index.updates === null) return skip("fwaii.com does not list update files");
  const mirrored = new Map<string, MirroredFile>();
  const githubReasons = new Map<string, string>();
  for (const file of offer.provider.resolveFiles(offer.info)) {
    const name = fileName(file.url);
    const { size, sha512 } = file.info;
    const listed = index.updates.get(name);
    if (typeof size !== "number" || typeof sha512 !== "string") {
      githubReasons.set(file.url.href, "the GitHub manifest has no size or sha512");
      continue;
    }
    if (listed === undefined) {
      githubReasons.set(file.url.href, "not listed in fwaii.com updates");
      continue;
    }
    if (listed !== size) {
      githubReasons.set(file.url.href, `fwaii.com lists ${listed} bytes, GitHub ${size}`);
      continue;
    }
    mirrored.set(file.url.href, {
      name,
      githubUrl: file.url.href,
      mirrorUrl: fwaiDesktopUpdateMirrorFileUrl(version, name, options.mirrorBase),
      size,
      sha512,
    });
  }
  return mirrored.size === 0
    ? skip("fwaii.com lists none of its files")
    : { mirrored, githubReasons };
}

/**
 * Points this one download at fwaii.com: the provider resolves mirrored files there (blockmaps for
 * a differential download follow the file), and a full download of one goes through
 * downloadMirrorFirst. The manifest, provider settings and requests elsewhere stay as they are.
 */
function routeThroughMirror(
  updater: UpdaterInternals,
  { mirrored: files, githubReasons }: MirrorPlan,
  options: UpdateSourceOptions,
) {
  const offer = updater.updateInfoAndProvider!;
  const provider = offer.provider;
  const mirrored: UpdaterProvider = Object.create(provider);
  const byMirrorUrl = new Map([...files.values()].map((file) => [file.mirrorUrl, file]));
  Object.defineProperty(mirrored, "resolveFiles", {
    value: (info: unknown) =>
      provider.resolveFiles(info).map((resolved) => {
        const file = files.get(resolved.url.href);
        return file === undefined ? resolved : { ...resolved, url: new URL(file.mirrorUrl) };
      }),
  });
  const routed = { info: offer.info, provider: mirrored };
  updater.updateInfoAndProvider = routed;

  const executor = updater.httpExecutor;
  const ownDownload = Object.getOwnPropertyDescriptor(executor, "download");
  const ownCreateRequest = Object.getOwnPropertyDescriptor(executor, "createRequest");
  const download = executor.download;
  const createRequest = executor.createRequest;
  const mirrorBase = new URL(options.mirrorBase);
  const differential = {
    over: false,
    file: null as MirroredFile | null,
    watch: null as TransferWatch | null,
    /** Requests to fwaii.com still open. */
    requests: new Set<ExecutorRequest>(),
  };
  const endDifferential = () => {
    differential.over = true;
    differential.watch?.stop();
  };
  const loggedGitHub = new Set<string>();

  // A differential download fetches blockmaps (the old version's too, when the cache has none) and
  // byte ranges through createRequest. Every one to fwaii.com gets the same watch as a full
  // download; when it fires they fail, and electron-updater then downloads the whole file, from
  // fwaii.com first.
  executor.createRequest = function (requestOptions, callback) {
    const host = `${requestOptions.hostname}${requestOptions.port ? `:${requestOptions.port}` : ""}`;
    const path = requestOptions.path ?? "";
    const target = `${requestOptions.protocol}//${host}${path}`;
    const file =
      byMirrorUrl.get(target.replace(/[?#].*$/, "").replace(/\.blockmap$/, "")) ??
      differential.file;
    if (
      host !== mirrorBase.host ||
      !path.startsWith(mirrorBase.pathname) ||
      file === null ||
      differential.over
    ) {
      return createRequest.call(this, requestOptions, callback);
    }
    if (differential.watch === null) {
      if (differential.file === null) {
        options.log(`downloading ${file.name} differentially from fwaii.com`);
      }
      differential.file = file;
      differential.watch = watchMirrorTransfer({
        name: file.name,
        githubUrl: file.githubUrl,
        deps: options,
        onFail: (reason) => {
          // Nothing open: electron-updater is working on local files, not waiting on fwaii.com.
          if (differential.requests.size === 0) {
            differential.watch = null;
            return;
          }
          options.log(`differential download of ${file.name} from fwaii.com stopped: ${reason}`);
          endDifferential();
          for (const request of differential.requests) {
            request.abort();
            request.emit("error", new Error(`fwaii.com: ${reason}`));
          }
        },
      });
    }
    const watch = differential.watch;
    // Time with nothing open was electron-updater's own work, not a wait on fwaii.com.
    if (differential.requests.size === 0) watch.data(0);
    const request = createRequest.call(this, requestOptions, (response) => {
      response.on("data", (chunk) => watch.data(chunk.length));
      callback(response);
    });
    differential.requests.add(request);
    request.once("close", () => differential.requests.delete(request));
    return request;
  };

  executor.download = function (url, destination, downloadOptions) {
    const file = byMirrorUrl.get(url.href);
    if (file === undefined) {
      const name = fileName(url);
      if (!loggedGitHub.has(name)) {
        loggedGitHub.add(name);
        const reason = githubReasons.get(url.href) ?? "not listed in fwaii.com updates";
        options.log(`using GitHub for ${name}: ${reason}`);
      }
      return download.call(this, url, destination, downloadOptions);
    }
    endDifferential();
    return downloadMirrorFirst(
      {
        ...file,
        destination,
        cancellation: downloadOptions.cancellationToken,
        onProgress: downloadOptions.onProgress,
        downloadFromGitHub: () =>
          download.call(this, new URL(file.githubUrl), destination, downloadOptions),
      },
      options,
    );
  };

  return (downloaded: boolean) => {
    if (downloaded && differential.file !== null && !differential.over) {
      options.log(`downloaded ${differential.file.name} differentially from fwaii.com`);
    }
    endDifferential();
    restoreOwn(executor, "download", ownDownload);
    restoreOwn(executor, "createRequest", ownCreateRequest);
    if (updater.updateInfoAndProvider === routed) {
      updater.updateInfoAndProvider = { info: offer.info, provider };
    }
  };
}

const restoreOwn = (target: object, key: string, own: PropertyDescriptor | undefined) => {
  if (own === undefined) Reflect.deleteProperty(target, key);
  else Object.defineProperty(target, key, own);
};

const updaterLog = DesktopObservability.makeComponentLogger("desktop-updater");

const productionOptions = (context: Context.Context<never>): UpdateSourceOptions => ({
  // electron-updater's own session, so a system or PAC proxy applies to both sources alike.
  fetch: (url, init) => getNetSession().fetch(url, init),
  clock: {
    now: () => performance.now(),
    // oxlint-disable-next-line effecttsgo/global-timers -- Runs inside electron-updater's promise-based download.
    setTimeout: (callback, ms) => setTimeout(callback, ms),
    clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  },
  log: (message) => {
    Effect.runForkWith(context)(updaterLog.logInfo(`update source: ${message}`));
  },
  limits: UPDATE_MIRROR_LIMITS,
  mirrorBase: FWAI_DESKTOP_UPDATE_MIRROR_BASE,
});

/** Routes the next download through fwaii.com when it mirrors it; the result undoes that. */
async function routeNextDownload(
  autoUpdater: AppUpdater,
  options: UpdateSourceOptions,
): Promise<((downloaded: boolean) => void) | null> {
  const updater = autoUpdater as unknown as UpdaterInternals;
  if (updater.downloadPromise != null) return null;
  const plan = await planMirror(updater, options).catch(() => null);
  return plan === null ? null : routeThroughMirror(updater, plan, options);
}

/**
 * electron-updater's downloadUpdate, fetching the release's files from fwaii.com first when it
 * mirrors them. Decided again for every download; nothing about the source is kept.
 */
export async function downloadUpdateMirrorFirst(
  autoUpdater: AppUpdater,
  options: UpdateSourceOptions,
): Promise<Array<string>> {
  const restore = await routeNextDownload(autoUpdater, options);
  if (restore === null) return autoUpdater.downloadUpdate();
  let downloaded = false;
  try {
    const files = await autoUpdater.downloadUpdate();
    downloaded = true;
    return files;
  } finally {
    restore(downloaded);
  }
}

/**
 * Runs `download`, the app's call of autoUpdater.downloadUpdate, with the release's files coming
 * from fwaii.com first; logs go to the desktop updater's log.
 */
export const fwaiMirrorFirst =
  (autoUpdater: AppUpdater) =>
  <A, E, R>(download: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.contextWith((context: Context.Context<never>) =>
      Effect.acquireUseRelease(
        Effect.promise(() => routeNextDownload(autoUpdater, productionOptions(context))),
        () => download,
        (restore, exit) =>
          Effect.sync(() => {
            if (restore === null) return;
            // Interrupting does not stop electron-updater's download: undo the routing when it ends.
            const running = (autoUpdater as unknown as UpdaterInternals).downloadPromise;
            if (Exit.hasInterrupts(exit) && running != null) {
              void running.then(
                () => restore(true),
                () => restore(false),
              );
            } else restore(Exit.isSuccess(exit));
          }),
      ),
    );
