// oxlint-disable effecttsgo/node-builtin-import -- Streams and hashes the update file inside electron-updater's own (promise-based) download, as its executor does.
import * as NodeCrypto from "node:crypto";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";

/** When a download leaves fwaii.com for GitHub. Kept together so they can be tuned in one place. */
export const UPDATE_MIRROR_LIMITS = {
  /** latest.json must answer within this. */
  indexTimeoutMs: 5_000,
  /** No body bytes for this long, counted from the request, switches to GitHub. */
  idleMs: 10_000,
  /** The average over this window decides "too slow"; also the gap between two GitHub probes. */
  slowWindowMs: 30_000,
  slowBytesPerSecond: 200 * 1024,
  /** GitHub is probed with one Range request of this size, for at most `probeMaxMs`. */
  probeBytes: 1024 * 1024,
  probeMaxMs: 8_000,
  tickMs: 1_000,
} as const;

export type UpdateMirrorLimits = typeof UPDATE_MIRROR_LIMITS;

export interface UpdateSourceClock {
  readonly now: () => number;
  readonly setTimeout: (callback: () => void, ms: number) => unknown;
  readonly clearTimeout: (handle: unknown) => void;
}

/** The updater's own network session in the app (system proxy included); plain fetch in tests. */
export type UpdateSourceFetch = (url: string, init: RequestInit) => Promise<Response>;

export interface UpdateSourceDeps {
  readonly fetch: UpdateSourceFetch;
  readonly clock: UpdateSourceClock;
  readonly log: (message: string) => void;
  readonly limits: UpdateMirrorLimits;
}

/** electron-updater's ProgressInfo. */
export interface UpdateDownloadProgress {
  readonly total: number;
  readonly delta: number;
  readonly transferred: number;
  readonly percent: number;
  readonly bytesPerSecond: number;
}

/** The parts of builder-util-runtime's CancellationToken this uses. */
export interface UpdateCancellation {
  readonly cancelled: boolean;
  onCancel(handler: () => void): void;
  removeListener(event: "cancel", handler: () => void): unknown;
  createPromise<R>(
    callback: (
      resolve: (value: R) => void,
      reject: (error: Error) => void,
      onCancel: (handler: () => void) => void,
    ) => void,
  ): Promise<R>;
}

export interface MirrorFileDownload {
  /** The GitHub file name, for logs. */
  readonly name: string;
  readonly mirrorUrl: string;
  readonly githubUrl: string;
  readonly destination: string;
  /** Size and sha512 from the GitHub update manifest. */
  readonly size: number;
  readonly sha512: string;
  readonly cancellation: UpdateCancellation;
  readonly onProgress: ((progress: UpdateDownloadProgress) => void) | undefined;
  /** electron-updater's own download of `githubUrl`, from scratch, with its retries and checks. */
  readonly downloadFromGitHub: () => Promise<string>;
}

type MirrorFailure = "no data" | "connect" | "interrupted" | "http" | "size" | "sha512" | "slow";

const FAILURE_LOG: Record<MirrorFailure, string> = {
  "no data": "no data received in time",
  connect: "connection failed",
  interrupted: "connection interrupted",
  http: "server error status",
  size: "size differs from the GitHub manifest",
  sha512: "sha512 differs from the GitHub manifest",
  slow: "too slow and GitHub measured faster",
};

const FILE_HEADERS = { accept: "*/*", "accept-encoding": "identity" };

// electron-updater's own rule: manifests carry base64, a 128-char hex string is hex.
const digestEncoding = (sha512: string): "hex" | "base64" =>
  /^[0-9a-f]{128}$/i.test(sha512) ? "hex" : "base64";

const closeFile = (file: NodeFS.WriteStream) =>
  file.closed || file.destroyed
    ? Promise.resolve()
    : new Promise<void>((resolve) => {
        file.once("close", () => resolve());
        file.end();
      });

export type WatchFailure = "no data" | "slow";

export interface TransferWatch {
  /** Bytes arrived from fwaii.com. */
  readonly data: (bytes: number) => void;
  /** No more decisions: the transfer ended (or `onFail` already fired). */
  readonly stop: () => void;
}

/**
 * Watches a transfer from fwaii.com: `onFail` fires once when no bytes arrive for `idleMs`, or
 * when the last `slowWindowMs` averaged under `slowBytesPerSecond` and a short Range request to
 * GitHub (`githubUrl`) measured faster. A GitHub that is not faster is asked again a window later.
 */
export function watchMirrorTransfer(input: {
  readonly name: string;
  readonly githubUrl: string;
  readonly deps: UpdateSourceDeps;
  readonly onFail: (reason: WatchFailure) => void;
  readonly onTick?: (now: number, transferred: number) => void;
}): TransferWatch {
  const { clock, limits } = input.deps;
  const probe = new AbortController();
  const state = {
    done: false,
    probing: false,
    lastDataAt: clock.now(),
    transferred: 0,
    nextSpeedCheckAt: clock.now() + limits.slowWindowMs,
    timer: undefined as unknown,
  };
  const samples = [{ at: state.lastDataAt, transferred: 0 }];
  const stop = () => {
    if (state.done) return;
    state.done = true;
    clock.clearTimeout(state.timer);
    probe.abort();
  };
  const fail = (reason: WatchFailure) => {
    if (state.done) return;
    stop();
    input.onFail(reason);
  };

  /** fwaii.com's average over the last `slowWindowMs`. */
  const windowRate = (now: number) => {
    while (samples.length > 1 && samples[1]!.at <= now - limits.slowWindowMs) samples.shift();
    const from = samples[0]!;
    return (state.transferred - from.transferred) / (Math.max(now - from.at, 1) / 1000);
  };

  const checkSpeed = (now: number) => {
    if (state.probing || now < state.nextSpeedCheckAt) return;
    if (windowRate(now) >= limits.slowBytesPerSecond) return;
    state.probing = true;
    void measureGitHub(input.githubUrl, probe.signal, input.deps).then((githubBytesPerSecond) => {
      state.probing = false;
      if (state.done) return;
      // The probe took up to probeMaxMs: compare with fwaii.com's rate as it is now.
      const bytesPerSecond = windowRate(clock.now());
      input.deps.log(
        `${input.name}: fwaii.com ${Math.round(bytesPerSecond)} B/s, GitHub ${Math.round(githubBytesPerSecond)} B/s`,
      );
      if (bytesPerSecond < limits.slowBytesPerSecond && githubBytesPerSecond > bytesPerSecond) {
        fail("slow");
      } else state.nextSpeedCheckAt = clock.now() + limits.slowWindowMs;
    });
  };

  const tick = () => {
    if (state.done) return;
    const now = clock.now();
    if (now - state.lastDataAt >= limits.idleMs) return fail("no data");
    samples.push({ at: now, transferred: state.transferred });
    input.onTick?.(now, state.transferred);
    checkSpeed(now);
    state.timer = clock.setTimeout(tick, limits.tickMs);
  };
  state.timer = clock.setTimeout(tick, limits.tickMs);

  return {
    data: (bytes) => {
      state.lastDataAt = clock.now();
      state.transferred += bytes;
    },
    stop,
  };
}

/**
 * Downloads one update file from fwaii.com and, when that fails or is too slow, from GitHub from
 * the first byte: at most one switch, never a file made of both. Only a file whose sha512 matches
 * the GitHub manifest is returned. The caller sees one download; only GitHub's failure reaches it.
 */
export async function downloadMirrorFirst(
  file: MirrorFileDownload,
  deps: UpdateSourceDeps,
): Promise<string> {
  deps.log(`downloading ${file.name} from fwaii.com`);
  const failure = await downloadFromMirror(file, deps);
  if (failure === null) {
    deps.log(`downloaded ${file.name} from fwaii.com`);
    return file.destination;
  }
  if (file.cancellation.cancelled) return file.cancellation.createPromise<string>(() => {});
  deps.log(`switching ${file.name} to GitHub: ${FAILURE_LOG[failure]}`);
  // GitHub's download rewrites the file from byte 0; this only frees the space sooner.
  await NodeFS.promises.rm(file.destination, { force: true }).catch(() => {});
  return file.downloadFromGitHub();
}

async function downloadFromMirror(
  file: MirrorFileDownload,
  deps: UpdateSourceDeps,
): Promise<MirrorFailure | null> {
  const { clock } = deps;
  const controller = new AbortController();
  const run = { failure: null as MirrorFailure | null, transferred: 0 };
  const fail = (reason: MirrorFailure) => {
    run.failure ??= reason;
    controller.abort();
  };
  const cancel = () => controller.abort();
  file.cancellation.onCancel(cancel);

  let reported = { at: clock.now(), transferred: 0 };
  const report = (now: number) => {
    if (file.onProgress === undefined || run.transferred === reported.transferred) return;
    const delta = run.transferred - reported.transferred;
    file.onProgress({
      total: file.size,
      delta,
      transferred: run.transferred,
      percent: (run.transferred / file.size) * 100,
      bytesPerSecond: Math.round(delta / (Math.max(now - reported.at, 1) / 1000)),
    });
    reported = { at: now, transferred: run.transferred };
  };
  const watch = watchMirrorTransfer({
    name: file.name,
    githubUrl: file.githubUrl,
    deps,
    onFail: fail,
    onTick: report,
  });

  let out: NodeFS.WriteStream | null = null;
  try {
    const response = await deps.fetch(file.mirrorUrl, {
      headers: FILE_HEADERS,
      signal: controller.signal,
      credentials: "omit",
      cache: "no-store",
      redirect: "follow",
    });
    const length = response.headers.get("content-length");
    if (response.status !== 200 || response.body === null) fail("http");
    else if (length !== null && Number(length) !== file.size) fail("size");
    if (run.failure !== null || response.body === null) {
      await response.body?.cancel().catch(() => {});
      return run.failure;
    }
    const hash = NodeCrypto.createHash("sha512");
    const sink = NodeFS.createWriteStream(file.destination, { flags: "w" });
    out = sink;
    const sinkError = NodeEvents.EventEmitter.once(sink, "error").then(
      ([error]: Array<unknown>) => {
        throw error;
      },
    );
    sinkError.catch(() => {});
    for await (const chunk of response.body) {
      watch.data(chunk.byteLength);
      run.transferred += chunk.byteLength;
      if (run.transferred > file.size) {
        fail("size");
        break;
      }
      hash.update(chunk);
      if (!sink.write(chunk))
        await Promise.race([NodeEvents.EventEmitter.once(sink, "drain"), sinkError]);
    }
    // Every byte is in: a probe answering now must not throw the file away.
    watch.stop();
    await Promise.race([closeFile(sink), sinkError]);
    if (run.failure !== null) return run.failure;
    if (file.cancellation.cancelled) return "interrupted";
    if (run.transferred !== file.size) return "size";
    if (hash.digest(digestEncoding(file.sha512)) !== file.sha512) return "sha512";
    report(clock.now());
    return null;
  } catch {
    return run.failure ?? (run.transferred > 0 ? "interrupted" : "connect");
  } finally {
    watch.stop();
    file.cancellation.removeListener("cancel", cancel);
    controller.abort();
    if (out !== null) await closeFile(out);
  }
}

/**
 * Bytes per second one small Range request to GitHub reaches within `probeMaxMs`. 0 when it fails
 * before the deadline: a burst and then a reset is not a working GitHub.
 */
async function measureGitHub(
  url: string,
  download: AbortSignal,
  deps: UpdateSourceDeps,
): Promise<number> {
  const { clock, limits } = deps;
  const controller = new AbortController();
  const stop = () => controller.abort();
  if (download.aborted) return 0;
  download.addEventListener("abort", stop);
  const startedAt = clock.now();
  let received = 0;
  let timedOut = false;
  const deadline = clock.setTimeout(() => {
    timedOut = true;
    stop();
  }, limits.probeMaxMs);
  try {
    const response = await deps.fetch(url, {
      headers: { ...FILE_HEADERS, range: `bytes=0-${limits.probeBytes - 1}` },
      signal: controller.signal,
      credentials: "omit",
      cache: "no-store",
      redirect: "follow",
    });
    if ((response.status !== 206 && response.status !== 200) || response.body === null) {
      await response.body?.cancel().catch(() => {});
      return 0;
    }
    for await (const chunk of response.body) {
      received += chunk.byteLength;
      if (received >= limits.probeBytes) break;
    }
  } catch {
    // A probe cut by its deadline still measured what arrived.
    if (!timedOut) return 0;
  } finally {
    clock.clearTimeout(deadline);
    download.removeEventListener("abort", stop);
    controller.abort();
  }
  if (received === 0) return 0;
  return received / (Math.max(clock.now() - startedAt, 1) / 1000);
}
