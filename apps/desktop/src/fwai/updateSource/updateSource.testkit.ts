// oxlint-disable effecttsgo/node-builtin-import -- Local HTTP servers and the files electron-updater downloads to.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeStream from "node:stream";
import * as NodeZlib from "node:zlib";

import { ElectronHttpExecutor } from "electron-updater/out/electronHttpExecutor.js";
import { NsisUpdater } from "electron-updater/out/NsisUpdater.js";
import { GitHubProvider } from "electron-updater/out/providers/GitHubProvider.js";

import { UPDATE_MIRROR_LIMITS, type UpdateSourceClock } from "./mirrorDownload.ts";
import type { UpdateSourceOptions } from "./fwaiUpdateSource.ts";

export const VERSION = "1.0.37";
export const EXE = `fwai-${VERSION}-x64.exe`;

export const bytes = (seed: string, length: number) => {
  const out = Buffer.alloc(length);
  let block = Buffer.alloc(0);
  for (let offset = 0; offset < length; offset += block.length) {
    block = NodeCrypto.createHash("sha512").update(`${seed}:${offset}`).digest();
    block.copy(out, offset);
  }
  return out;
};

const sha512 = (data: Buffer) => NodeCrypto.createHash("sha512").update(data).digest("base64");

/** A clock that moves only when a test says so. */
function manualClock() {
  let now = 0;
  const timers = new Map<number, { at: number; callback: () => void }>();
  let nextId = 0;
  const clock: UpdateSourceClock & { advance(ms: number): void } = {
    now: () => now,
    setTimeout: (callback, ms) => {
      timers.set(++nextId, { at: now + ms, callback });
      return nextId;
    },
    clearTimeout: (handle) => {
      timers.delete(handle as number);
    },
    advance: (ms) => {
      const until = now + ms;
      for (;;) {
        const due = [...timers.entries()]
          .filter(([, timer]) => timer.at <= until)
          .toSorted((a, b) => a[1].at - b[1].at)[0];
        if (due === undefined) break;
        timers.delete(due[0]);
        now = due[1].at;
        due[1].callback();
      }
      now = until;
    },
  };
  return clock;
}

export interface SeenRequest {
  readonly path: string;
  readonly headers: NodeHttp.IncomingHttpHeaders;
  /** Resolves when the client goes away before the response ended. */
  readonly aborted: Promise<void>;
}

type Handler = (
  request: NodeHttp.IncomingMessage,
  response: NodeHttp.ServerResponse,
) => void | Promise<void>;

export interface TestServer {
  readonly origin: string;
  readonly requests: Array<SeenRequest>;
  handler: Handler;
  /** Resolves with the next request whose path ends with `suffix`. */
  next(suffix: string): Promise<SeenRequest>;
  close(): Promise<void>;
}

export async function startServer(handler: Handler = notFound): Promise<TestServer> {
  const sockets = new Set<NodeNet.Socket>();
  const waiters: Array<{ suffix: string; resolve: (request: SeenRequest) => void }> = [];
  const requests: Array<SeenRequest> = [];
  const server: TestServer = {
    origin: "",
    requests,
    handler,
    next: (suffix) => {
      const seen = requests.find((request) => request.path.endsWith(suffix) && !taken.has(request));
      if (seen !== undefined) {
        taken.add(seen);
        return Promise.resolve(seen);
      }
      return new Promise((resolve) => waiters.push({ suffix, resolve }));
    },
    close: () =>
      new Promise((resolve) => {
        for (const socket of sockets) socket.destroy();
        http.close(() => resolve());
      }),
  };
  const taken = new Set<SeenRequest>();
  const http = NodeHttp.createServer((request, response) => {
    const aborted = new Promise<void>((resolve) => {
      response.once("close", () => {
        if (!response.writableFinished) resolve();
      });
    });
    const seen = { path: request.url ?? "", headers: request.headers, aborted };
    requests.push(seen);
    const waiter = waiters.findIndex((entry) => seen.path.endsWith(entry.suffix));
    if (waiter !== -1) {
      taken.add(seen);
      waiters.splice(waiter, 1)[0]!.resolve(seen);
    }
    void server.handler(request, response);
  });
  http.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  const address = http.address() as NodeNet.AddressInfo;
  return Object.assign(server, { origin: `http://127.0.0.1:${address.port}` });
}

function notFound(_: NodeHttp.IncomingMessage, response: NodeHttp.ServerResponse) {
  response.writeHead(404).end();
}

/** Serves `files` by path suffix, honouring single byte ranges as GitHub and fwaii.com do. */
export function serveFiles(files: ReadonlyMap<string, Buffer>): Handler {
  return (request, response) => {
    const path = decodeURIComponent(new URL(request.url ?? "/", "http://x").pathname);
    const entry = [...files.entries()].find(([suffix]) => path.endsWith(`/${suffix}`));
    if (entry === undefined) return notFound(request, response);
    const data = entry[1];
    const range = /^bytes=(\d+)-(\d*)$/.exec(request.headers.range ?? "");
    if (range === null) {
      response.writeHead(200, { "content-length": data.length }).end(data);
      return;
    }
    const start = Number(range[1]);
    const end = Math.min(range[2] === "" ? data.length - 1 : Number(range[2]), data.length - 1);
    response
      .writeHead(206, {
        "content-length": end - start + 1,
        "content-range": `bytes ${start}-${end}/${data.length}`,
      })
      .end(data.subarray(start, end + 1));
  };
}

export const mirrorIndex = (version: string, updates?: ReadonlyArray<readonly [string, number]>) =>
  JSON.stringify({
    version,
    assets: [],
    ...(updates === undefined ? {} : { updates: updates.map(([name, size]) => ({ name, size })) }),
  });

/** fetch that reports, per URL suffix, how many body bytes the code under test has read. */
export function countingFetch() {
  const read = new Map<string, number>();
  const waiters: Array<{ suffix: string; bytes: number; resolve: () => void }> = [];
  const notify = () => {
    for (const waiter of waiters.slice()) {
      const total = [...read.entries()]
        .filter(([url]) => url.endsWith(waiter.suffix))
        .reduce((sum, [, count]) => sum + count, 0);
      if (total >= waiter.bytes) {
        waiters.splice(waiters.indexOf(waiter), 1);
        waiter.resolve();
      }
    }
  };
  const fetchWithCount = async (url: string, init: RequestInit) => {
    // oxlint-disable-next-line effecttsgo/global-fetch -- Node's fetch stands in for Electron's session.fetch.
    const response = await fetch(url, init);
    if (response.body === null) return response;
    const key = `${read.size}:${url}`;
    read.set(key, 0);
    const counted = response.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          read.set(key, (read.get(key) ?? 0) + chunk.byteLength);
          controller.enqueue(chunk);
          notify();
        },
      }),
    );
    return new Response(counted, { status: response.status, headers: response.headers });
  };
  return {
    fetch: fetchWithCount,
    /** Resolves once at least `bytes` of responses for URLs ending with `suffix` were read. */
    hasRead: (suffix: string, bytes: number) =>
      new Promise<void>((resolve) => {
        waiters.push({ suffix, bytes, resolve });
        notify();
      }),
  };
}

/** electron-updater's executor over Node's http, as Electron's net would carry it. */
class NodeExecutor extends ElectronHttpExecutor {
  private readonly proxy: string | undefined;

  constructor(proxy: string | undefined) {
    super();
    this.proxy = proxy;
  }

  override createRequest(options: NodeHttp.RequestOptions, callback: (response: unknown) => void) {
    const { protocol: _protocol, ...rest } = options as NodeHttp.RequestOptions & {
      redirect?: string;
    };
    delete (rest as { redirect?: string }).redirect;
    if (this.proxy === undefined)
      return NodeHttp.request({ ...rest, agent: false }, callback) as never;
    const target = `http://${rest.hostname}${rest.port ? `:${rest.port}` : ""}${rest.path}`;
    return NodeHttp.request(proxyRequest(this.proxy, target, rest), callback) as never;
  }
}

/** A forward-proxy request: absolute URL to the proxy, as a session with a proxy sends it. */
const proxyRequest = (
  proxy: string,
  target: string,
  options: NodeHttp.RequestOptions,
): NodeHttp.RequestOptions => ({
  ...options,
  agent: false,
  hostname: new URL(proxy).hostname,
  port: new URL(proxy).port,
  path: target,
  headers: { ...options.headers, host: new URL(target).host },
});

/** fetch through a forward proxy, the way the updater's session sends through a system proxy. */
const proxiedFetch =
  (proxy: string) =>
  (url: string, init: RequestInit): Promise<Response> =>
    new Promise((resolve, reject) => {
      const request = NodeHttp.request(
        proxyRequest(proxy, url, {
          method: "GET",
          headers: Object.fromEntries(new Headers(init.headers).entries()),
          signal: init.signal ?? undefined,
        }),
        (response) => {
          const headers = new Headers();
          for (const [name, value] of Object.entries(response.headers)) {
            if (typeof value === "string") headers.set(name, value);
          }
          const body = NodeStream.Readable.toWeb(response) as ReadableStream<Uint8Array>;
          resolve(new Response(body, { status: response.statusCode ?? 0, headers }));
        },
      );
      request.on("error", reject);
      request.end();
    });

export interface UpdaterHarness {
  readonly updater: NsisUpdater;
  readonly cacheDir: string;
  readonly events: Array<string>;
  readonly downloaded: Array<{ downloadedFile: string }>;
  readonly progress: Array<number>;
  readonly options: UpdateSourceOptions & { clock: ReturnType<typeof manualClock> };
  readonly logs: Array<string>;
  /** Resolves once a log line contains `text`. */
  logged(text: string): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
}

export interface ReleaseFile {
  readonly name: string;
  readonly data: Buffer;
}

/**
 * A real NsisUpdater whose last check found `files` of VERSION on a GitHub-shaped feed at
 * `github`, with the mirror at `mirror`. Only the download runs; nothing installs.
 */
export function makeUpdater(input: {
  readonly github: TestServer;
  readonly mirror: TestServer;
  readonly files: ReadonlyArray<ReleaseFile>;
  readonly fetch?: UpdateSourceOptions["fetch"];
  readonly feed?: Record<string, unknown>;
  readonly version?: string;
  /** Sends every request of both sources through this forward proxy. */
  readonly proxy?: string;
}): UpdaterHarness {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fwai-update-source-"));
  const configPath = NodePath.join(root, "app-update.yml");
  NodeFS.writeFileSync(configPath, "updaterCacheDirName: fwai-updater\n");
  const app = {
    version: "1.0.36",
    name: "fwai",
    isPackaged: true,
    appUpdateConfigPath: configPath,
    userDataPath: root,
    baseCachePath: root,
    whenReady: () => Promise.resolve(),
    relaunch: () => {},
    quit: () => {},
    onQuit: () => {},
  };
  const updater = new NsisUpdater(null, app);
  updater.logger = null;
  updater.autoDownload = false;
  updater.disableWebInstaller = true;
  const internals = updater as unknown as {
    httpExecutor: ElectronHttpExecutor;
    updateInfoAndProvider: unknown;
  };
  internals.httpExecutor = new NodeExecutor(input.proxy);
  const version = input.version ?? VERSION;
  const feed = input.feed ?? {
    provider: "github",
    owner: "dobig",
    repo: "fwai-releases",
    host: new URL(input.github.origin).host,
    protocol: "http",
  };
  const provider = new GitHubProvider(feed as never, updater, {
    isUseMultipleRangeRequest: false,
    platform: "win32",
    executor: internals.httpExecutor,
  });
  const files = input.files.map((file) => ({
    url: file.name,
    sha512: sha512(file.data),
    size: file.data.length,
  }));
  internals.updateInfoAndProvider = {
    info: {
      version,
      tag: `v${version}`,
      files,
      path: files[0]!.url,
      sha512: files[0]!.sha512,
      releaseDate: "2026-12-30T00:00:00.000Z",
    },
    provider,
  };
  const events: Array<string> = [];
  const downloaded: Array<{ downloadedFile: string }> = [];
  const progress: Array<number> = [];
  for (const event of ["error", "update-cancelled", "update-downloaded"]) {
    updater.on(event as "error", () => events.push(event));
  }
  updater.on("update-downloaded", (info) => downloaded.push(info as { downloadedFile: string }));
  updater.on("download-progress", (info) => progress.push(info.transferred));
  const logs: Array<string> = [];
  const logWaiters: Array<{ text: string; resolve: () => void }> = [];
  const log = (message: string) => {
    logs.push(message);
    for (const waiter of logWaiters.slice()) {
      if (!message.includes(waiter.text)) continue;
      logWaiters.splice(logWaiters.indexOf(waiter), 1);
      waiter.resolve();
    }
  };
  const clock = manualClock();
  return {
    updater,
    cacheDir: NodePath.join(root, "fwai-updater"),
    events,
    downloaded,
    progress,
    logs,
    logged: (text) =>
      logs.some((message) => message.includes(text))
        ? Promise.resolve()
        : new Promise((resolve) => logWaiters.push({ text, resolve })),
    options: {
      fetch: input.fetch ?? (input.proxy === undefined ? fetch : proxiedFetch(input.proxy)),
      clock,
      log,
      limits: UPDATE_MIRROR_LIMITS,
      mirrorBase: `${input.mirror.origin}/download/fwai/`,
    },
    [Symbol.asyncDispose]: async () => {
      NodeFS.rmSync(root, { recursive: true, force: true });
    },
  };
}

/** A version-2 blockmap of `data` in `blockSize` blocks, gzipped as electron-builder writes it. */
export function blockmap(data: Buffer, blockSize: number) {
  const checksums: Array<string> = [];
  const sizes: Array<number> = [];
  for (let offset = 0; offset < data.length; offset += blockSize) {
    const block = data.subarray(offset, offset + blockSize);
    checksums.push(NodeCrypto.createHash("sha256").update(block).digest("base64"));
    sizes.push(block.length);
  }
  return NodeZlib.gzipSync(
    JSON.stringify({ version: "2", files: [{ name: "file", offset: 0, checksums, sizes }] }),
  );
}
