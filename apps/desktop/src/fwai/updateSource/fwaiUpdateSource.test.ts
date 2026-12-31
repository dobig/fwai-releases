// oxlint-disable effecttsgo/node-builtin-import -- Reads the files electron-updater downloaded.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type * as NodeHttp from "node:http";

import { MacUpdater } from "electron-updater/out/MacUpdater.js";
import type { ResolvedUpdateFileInfo } from "electron-updater/out/types.js";
import { findFile } from "electron-updater/out/providers/Provider.js";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { downloadUpdateMirrorFirst } from "./fwaiUpdateSource.ts";
import {
  blockmap,
  bytes,
  countingFetch,
  EXE,
  makeUpdater,
  mirrorIndex,
  serveFiles,
  startServer,
  type TestServer,
  VERSION,
} from "./updateSource.testkit.ts";

const RELEASE = bytes("release", 300_000);
const TAMPERED = bytes("tampered", RELEASE.length);
const INDEX = mirrorIndex(VERSION, [[EXE, RELEASE.length]]);

let servers: Array<TestServer> = [];
afterEach(async () => {
  await Promise.all(servers.map((server) => server.close()));
  servers = [];
});

type Handler = TestServer["handler"];

/** GitHub serving the release, fwaii.com serving `index` and then `files`. */
async function sources(input: { index?: string; files?: Handler; github?: Handler } = {}) {
  const github = await startServer(input.github ?? serveFiles(new Map([[EXE, RELEASE]])));
  const files = input.files ?? serveFiles(new Map([[EXE, RELEASE]]));
  const mirror = await startServer((request, response) => {
    if (!request.url?.endsWith("/latest.json")) return files(request, response);
    if (input.index === undefined) response.end(INDEX);
    else response.writeHead(200, { "content-type": "application/json" }).end(input.index);
  });
  servers.push(github, mirror);
  return { github, mirror };
}

const fileRequests = (server: TestServer) =>
  server.requests.filter((request) => !request.path.endsWith("/latest.json"));
const paths = (server: TestServer) => fileRequests(server).map((request) => request.path);
const mirrorPath = `/download/fwai/v${VERSION}/${EXE}`;
const githubPath = `/dobig/fwai-releases/releases/download/v${VERSION}/${EXE}`;

function release(input: Parameters<typeof makeUpdater>[0]) {
  const harness = makeUpdater(input);
  harness.updater.disableDifferentialDownload = true;
  const download = downloadUpdateMirrorFirst(harness.updater, harness.options);
  return {
    harness,
    download,
    /** What update-downloaded handed over, read from disk. */
    downloadedBytes: () => NodeFS.readFileSync(harness.downloaded[0]!.downloadedFile),
  };
}

/** Writes the response head and `body`, then keeps the connection open. */
const hang =
  (body: Buffer = Buffer.alloc(0)): Handler =>
  (_, response) => {
    response.writeHead(200, { "content-length": RELEASE.length });
    if (body.length > 0) response.write(body);
    else response.flushHeaders();
  };

/** Sends `body` and then cuts the connection. */
const cutAfter =
  (body: Buffer): Handler =>
  (request, response) => {
    response.writeHead(200, { "content-length": RELEASE.length });
    response.write(body, () => request.socket.destroy());
  };

const status =
  (code: number): Handler =>
  (_, response) => {
    response.writeHead(code).end();
  };

describe("full update download source", () => {
  it("downloads from fwaii.com when latest.json lists the file, with no identifying headers", async () => {
    const { github, mirror } = await sources();
    const run = release({ github, mirror, files: [{ name: EXE, data: RELEASE }] });
    await using _ = run.harness;
    await run.download;
    expect(run.harness.events).toEqual(["update-downloaded"]);
    expect(run.downloadedBytes().equals(RELEASE)).toBe(true);
    expect(paths(mirror)).toEqual([mirrorPath]);
    expect(paths(github)).toEqual([]);
    for (const request of mirror.requests) {
      expect(request.headers.authorization).toBeUndefined();
      expect(request.headers.cookie).toBeUndefined();
    }
    expect(run.harness.logs).toContain(`downloading ${EXE} from fwaii.com`);
  });

  it.each([
    ["the connection fails", (_: NodeHttp.IncomingMessage) => _.socket.destroy()],
    ["it answers 404", status(404)],
    ["it answers 503", status(503)],
  ] as const)("switches to GitHub when %s", async (_, files) => {
    const { github, mirror } = await sources({ files: files as Handler });
    const run = release({ github, mirror, files: [{ name: EXE, data: RELEASE }] });
    await using __ = run.harness;
    await run.download;
    expect(run.harness.events).toEqual(["update-downloaded"]);
    expect(run.downloadedBytes().equals(RELEASE)).toBe(true);
    expect(paths(mirror)).toEqual([mirrorPath]);
    expect(paths(github)).toEqual([githubPath]);
  });

  it("switches to GitHub after 10 seconds without data and drops the fwaii.com request", async () => {
    const { github, mirror } = await sources({ files: hang() });
    const run = release({ github, mirror, files: [{ name: EXE, data: RELEASE }] });
    await using _ = run.harness;
    const request = await mirror.next(mirrorPath);
    run.harness.options.clock.advance(9_000);
    expect(paths(github)).toEqual([]);
    run.harness.options.clock.advance(1_000);
    await request.aborted;
    await run.download;
    expect(run.harness.events).toEqual(["update-downloaded"]);
    expect(run.downloadedBytes().equals(RELEASE)).toBe(true);
    expect(paths(github)).toEqual([githubPath]);
    expect(run.harness.logs).toContain(`switching ${EXE} to GitHub: no data received in time`);
  });

  it("downloads the whole file again from GitHub when fwaii.com breaks off half way", async () => {
    const half = RELEASE.subarray(0, RELEASE.length / 2);
    const { github, mirror } = await sources({ files: cutAfter(half) });
    const run = release({ github, mirror, files: [{ name: EXE, data: RELEASE }] });
    await using _ = run.harness;
    await run.download;
    expect(run.harness.events).toEqual(["update-downloaded"]);
    expect(run.downloadedBytes().equals(RELEASE)).toBe(true);
    const [fromGitHub] = fileRequests(github);
    expect(fromGitHub?.headers.range).toBeUndefined();
  });

  it("never hands over a file whose sha512 differs, and replaces it with GitHub's", async () => {
    const { github, mirror } = await sources({ files: serveFiles(new Map([[EXE, TAMPERED]])) });
    const run = release({ github, mirror, files: [{ name: EXE, data: RELEASE }] });
    await using _ = run.harness;
    await run.download;
    expect(run.harness.events).toEqual(["update-downloaded"]);
    expect(run.downloadedBytes().equals(RELEASE)).toBe(true);
    expect(paths(github)).toEqual([githubPath]);
    expect(run.harness.logs).toContain(
      `switching ${EXE} to GitHub: sha512 differs from the GitHub manifest`,
    );
  });

  it("fails once, without a download, when both sources fail", async () => {
    const tampered = serveFiles(new Map([[EXE, TAMPERED]]));
    const { github, mirror } = await sources({ files: tampered, github: tampered });
    const run = release({ github, mirror, files: [{ name: EXE, data: RELEASE }] });
    await using _ = run.harness;
    await expect(run.download).rejects.toThrow(/sha512 checksum mismatch/);
    expect(run.harness.events).toEqual(["error"]);
    expect(NodeFS.readdirSync(run.harness.cacheDir, { recursive: true })).not.toContain(EXE);
  });

  describe("when fwaii.com stays below 200 KB/s for 30 seconds", () => {
    /** Feeds fwaii.com 1 KB per second until `seconds` have passed. */
    async function trickle(
      run: ReturnType<typeof release>,
      counter: ReturnType<typeof countingFetch>,
      response: NodeHttp.ServerResponse,
      seconds: number,
      sent = { bytes: 0 },
    ) {
      for (let second = 0; second < seconds; second++) {
        response.write(RELEASE.subarray(sent.bytes, sent.bytes + 1024));
        sent.bytes += 1024;
        await counter.hasRead(mirrorPath, sent.bytes);
        run.harness.options.clock.advance(1_000);
      }
      return sent;
    }

    it("switches when a Range request finds GitHub faster", async () => {
      let mirrorResponse: NodeHttp.ServerResponse | undefined;
      const { github, mirror } = await sources({
        files: (_, response) => {
          mirrorResponse = response;
          response.writeHead(200, { "content-length": RELEASE.length });
        },
      });
      const counter = countingFetch();
      const run = release({
        github,
        mirror,
        files: [{ name: EXE, data: RELEASE }],
        fetch: counter.fetch,
      });
      await using _ = run.harness;
      const request = await mirror.next(mirrorPath);
      await trickle(run, counter, mirrorResponse!, 30);
      await request.aborted;
      await run.download;
      const [probe, full] = fileRequests(github);
      expect(probe?.headers.range).toBe("bytes=0-1048575");
      expect(full?.headers.range).toBeUndefined();
      expect(run.downloadedBytes().equals(RELEASE)).toBe(true);
      expect(run.harness.events).toEqual(["update-downloaded"]);
      expect(run.harness.logs).toContain(
        `switching ${EXE} to GitHub: too slow and GitHub measured faster`,
      );
    });

    it("keeps downloading from fwaii.com when GitHub is not faster", async () => {
      let mirrorResponse: NodeHttp.ServerResponse | undefined;
      const { github, mirror } = await sources({
        files: (_, response) => {
          mirrorResponse = response;
          response.writeHead(200, { "content-length": RELEASE.length });
        },
        github: hang(),
      });
      const counter = countingFetch();
      const run = release({
        github,
        mirror,
        files: [{ name: EXE, data: RELEASE }],
        fetch: counter.fetch,
      });
      await using _ = run.harness;
      await mirror.next(mirrorPath);
      const sent = await trickle(run, counter, mirrorResponse!, 30);
      const probe = await github.next(githubPath);
      expect(probe.headers.range).toBe("bytes=0-1048575");
      await trickle(run, counter, mirrorResponse!, 8, sent);
      await probe.aborted;
      mirrorResponse!.end(RELEASE.subarray(sent.bytes));
      await run.download;
      expect(fileRequests(github)).toHaveLength(1);
      expect(run.downloadedBytes().equals(RELEASE)).toBe(true);
      expect(run.harness.events).toEqual(["update-downloaded"]);
      expect(run.harness.progress.at(-1)).toBe(RELEASE.length);
    });

    it("keeps downloading from fwaii.com when the GitHub probe breaks off early", async () => {
      let mirrorResponse: NodeHttp.ServerResponse | undefined;
      const { github, mirror } = await sources({
        files: (_, response) => {
          mirrorResponse = response;
          response.writeHead(200, { "content-length": RELEASE.length });
        },
        github: cutAfter(RELEASE.subarray(0, 16 * 1024)),
      });
      const counter = countingFetch();
      const run = release({
        github,
        mirror,
        files: [{ name: EXE, data: RELEASE }],
        fetch: counter.fetch,
      });
      await using _ = run.harness;
      await mirror.next(mirrorPath);
      const sent = await trickle(run, counter, mirrorResponse!, 30);
      await run.harness.logged("GitHub 0 B/s");
      mirrorResponse!.end(RELEASE.subarray(sent.bytes));
      await run.download;
      expect(fileRequests(github)).toHaveLength(1);
      expect(run.downloadedBytes().equals(RELEASE)).toBe(true);
      expect(run.harness.events).toEqual(["update-downloaded"]);
      expect(run.harness.logs).toContain(`downloaded ${EXE} from fwaii.com`);
    });
  });

  it.each([
    ["does not list", undefined, "not listed in fwaii.com updates"],
    [
      "lists with another size",
      RELEASE.length - 1,
      `fwaii.com lists ${RELEASE.length - 1} bytes, GitHub ${RELEASE.length}`,
    ],
  ] as const)(
    "uses GitHub for a file fwaii.com %s, and says why",
    async (_, listedSize, reason) => {
      const chosen = `fwai-${VERSION}-setup.exe`;
      const other = `fwai-${VERSION}-other.exe`;
      const { github, mirror } = await sources({
        index: mirrorIndex(VERSION, [
          [other, RELEASE.length],
          ...(listedSize === undefined ? [] : [[chosen, listedSize] as const]),
        ]),
        github: serveFiles(new Map([[chosen, RELEASE]])),
      });
      const run = release({
        github,
        mirror,
        files: [
          { name: chosen, data: RELEASE },
          { name: other, data: RELEASE },
        ],
      });
      await using __ = run.harness;
      await run.download;
      expect(run.harness.events).toEqual(["update-downloaded"]);
      expect(paths(mirror)).toEqual([]);
      expect(paths(github)).toEqual([
        `/dobig/fwai-releases/releases/download/v${VERSION}/${chosen}`,
      ]);
      expect(run.harness.logs).toContain(`using GitHub for ${chosen}: ${reason}`);
    },
  );

  it.each([
    ["is unreachable", status(500)],
    [
      "is not JSON",
      (_: NodeHttp.IncomingMessage, response: NodeHttp.ServerResponse) => response.end("<html>"),
    ],
    [
      "has no updates field",
      (_: NodeHttp.IncomingMessage, response: NodeHttp.ServerResponse) =>
        response.end(mirrorIndex(VERSION)),
    ],
    [
      "names another version",
      (_: NodeHttp.IncomingMessage, response: NodeHttp.ServerResponse) =>
        response.end(mirrorIndex("1.0.36", [[EXE, RELEASE.length]])),
    ],
    [
      "lists another size",
      (_: NodeHttp.IncomingMessage, response: NodeHttp.ServerResponse) =>
        response.end(mirrorIndex(VERSION, [[EXE, RELEASE.length - 1]])),
    ],
    [
      "does not list the file",
      (_: NodeHttp.IncomingMessage, response: NodeHttp.ServerResponse) =>
        response.end(mirrorIndex(VERSION, [[`fwai-${VERSION}-arm64.exe`, 1]])),
    ],
  ] as const)("uses only GitHub when latest.json %s", async (_, index) => {
    const github = await startServer(serveFiles(new Map([[EXE, RELEASE]])));
    const mirror = await startServer((request, response) =>
      request.url?.endsWith("/latest.json")
        ? (index as Handler)(request, response)
        : serveFiles(new Map([[EXE, RELEASE]]))(request, response),
    );
    servers.push(github, mirror);
    const run = release({ github, mirror, files: [{ name: EXE, data: RELEASE }] });
    await using __ = run.harness;
    await run.download;
    expect(mirror.requests.map((request) => request.path)).toEqual(["/download/fwai/latest.json"]);
    expect(paths(github)).toEqual([githubPath]);
    expect(run.harness.events).toEqual(["update-downloaded"]);
  });

  it.each([
    [
      "an administrator's mirror",
      { feed: { provider: "generic", url: "http://127.0.0.1:9/updates" } },
    ],
    [
      "another GitHub repository",
      { feed: { provider: "github", owner: "dobig", repo: "fwai_code" } },
    ],
    ["a prerelease", { version: `${VERSION}-nightly.20261230.1` }],
  ] as const)("never asks fwaii.com for %s", async (_, variant) => {
    const { github, mirror } = await sources();
    const harness = makeUpdater({
      github,
      mirror,
      files: [{ name: EXE, data: RELEASE }],
      ...("feed" in variant
        ? { feed: { host: new URL(github.origin).host, protocol: "http", ...variant.feed } }
        : variant),
    });
    await using __ = harness;
    harness.updater.disableDifferentialDownload = true;
    await downloadUpdateMirrorFirst(harness.updater, harness.options).catch(() => {});
    expect(mirror.requests).toEqual([]);
  });

  it.each([
    ["the nightly channel", (updater: { channel: string | null }) => (updater.channel = "nightly")],
    ["prereleases", (updater: { allowPrerelease: boolean }) => (updater.allowPrerelease = true)],
  ] as const)("never asks fwaii.com on %s", async (_, configure) => {
    const { github, mirror } = await sources();
    const run = makeUpdater({ github, mirror, files: [{ name: EXE, data: RELEASE }] });
    await using __ = run;
    run.updater.disableDifferentialDownload = true;
    configure(run.updater as never);
    await downloadUpdateMirrorFirst(run.updater, run.options);
    expect(mirror.requests).toEqual([]);
    expect(paths(github)).toEqual([githubPath]);
  });

  it("sends both sources' requests through the updater's proxy", async () => {
    const github = serveFiles(new Map([[EXE, RELEASE]]));
    const proxy = await startServer((request, response) => {
      const target = new URL(request.url ?? "");
      if (target.host === "github.fwai.test") return github(request, response);
      if (target.pathname.endsWith("/latest.json")) return void response.end(INDEX);
      if (target.host === "mirror.fwai.test") return status(503)(request, response);
      return status(502)(request, response);
    });
    servers.push(proxy);
    const harness = makeUpdater({
      github: { origin: "http://github.fwai.test" } as TestServer,
      mirror: { origin: "http://mirror.fwai.test" } as TestServer,
      files: [{ name: EXE, data: RELEASE }],
      proxy: proxy.origin,
    });
    await using _ = harness;
    harness.updater.disableDifferentialDownload = true;
    await downloadUpdateMirrorFirst(harness.updater, harness.options);
    expect(harness.events).toEqual(["update-downloaded"]);
    // *.fwai.test resolves nowhere, so only requests sent through the proxy could be answered.
    expect(proxy.requests.map((request) => request.path)).toEqual([
      "http://mirror.fwai.test/download/fwai/latest.json",
      `http://mirror.fwai.test${mirrorPath}`,
      `http://github.fwai.test${githubPath}`,
    ]);
  });

  it("leaves the provider and executor as they were, so the next download decides again", async () => {
    const { github, mirror } = await sources();
    const run = release({ github, mirror, files: [{ name: EXE, data: RELEASE }] });
    await using _ = run.harness;
    const internals = run.harness.updater as unknown as {
      updateInfoAndProvider: { provider: object };
      httpExecutor: object;
    };
    const provider = internals.updateInfoAndProvider.provider;
    await run.download;
    expect(internals.updateInfoAndProvider.provider).toBe(provider);
    expect(Object.hasOwn(internals.httpExecutor, "download")).toBe(false);
  });

  describe("differential download", () => {
    const BLOCK = 16 * 1024;
    const OLD = Buffer.concat([
      RELEASE.subarray(0, BLOCK * 4),
      bytes("old", RELEASE.length - BLOCK * 4),
    ]);

    /**
     * The installed version's installer and blockmap, as a previous update left them; a fresh
     * install leaves no blockmap.
     */
    function previousInstaller(cacheDir: string, withBlockmap = true) {
      NodeFS.mkdirSync(cacheDir, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(cacheDir, "installer.exe"), OLD);
      if (withBlockmap) {
        NodeFS.writeFileSync(NodePath.join(cacheDir, "current.blockmap"), blockmap(OLD, BLOCK));
      }
    }

    it("fetches only the changed blocks from fwaii.com when it has the blockmap", async () => {
      const files = new Map([
        [EXE, RELEASE],
        [`${EXE}.blockmap`, blockmap(RELEASE, BLOCK)],
      ]);
      const { github, mirror } = await sources({ files: serveFiles(files) });
      const harness = makeUpdater({ github, mirror, files: [{ name: EXE, data: RELEASE }] });
      await using _ = harness;
      previousInstaller(harness.cacheDir);
      await downloadUpdateMirrorFirst(harness.updater, harness.options);
      expect(harness.events).toEqual(["update-downloaded"]);
      const ranges = fileRequests(mirror).filter((request) => request.path === mirrorPath);
      expect(ranges.length).toBeGreaterThan(0);
      expect(ranges.every((request) => request.headers.range?.startsWith("bytes="))).toBe(true);
      expect(paths(github)).toEqual([]);
      const [downloaded] = harness.downloaded;
      expect(NodeFS.readFileSync(downloaded!.downloadedFile).equals(RELEASE)).toBe(true);
      expect(harness.logs).toContain(`downloading ${EXE} differentially from fwaii.com`);
      expect(harness.logs).toContain(`downloaded ${EXE} differentially from fwaii.com`);
    });

    it("downloads the whole file from fwaii.com when the old version's blockmap stalls", async () => {
      const oldBlockmap = "/download/fwai/v1.0.36/fwai-1.0.36-x64.exe.blockmap";
      const serve = serveFiles(
        new Map([
          [EXE, RELEASE],
          [`${EXE}.blockmap`, blockmap(RELEASE, BLOCK)],
        ]),
      );
      const { github, mirror } = await sources({
        files: (request, response) =>
          request.url === oldBlockmap ? hang()(request, response) : serve(request, response),
      });
      const harness = makeUpdater({ github, mirror, files: [{ name: EXE, data: RELEASE }] });
      await using _ = harness;
      previousInstaller(harness.cacheDir, false);
      const download = downloadUpdateMirrorFirst(harness.updater, harness.options);
      const stalled = await mirror.next(oldBlockmap);
      harness.options.clock.advance(10_000);
      await stalled.aborted;
      await download;
      expect(harness.events).toEqual(["update-downloaded"]);
      expect(paths(mirror)).toEqual([`${mirrorPath}.blockmap`, oldBlockmap, mirrorPath]);
      expect(fileRequests(mirror).at(-1)?.headers.range).toBeUndefined();
      expect(paths(github)).toEqual([]);
      expect(harness.logs).toContain(
        `differential download of ${EXE} from fwaii.com stopped: no data`,
      );
      expect(harness.logs).not.toContain(`downloaded ${EXE} differentially from fwaii.com`);
    });

    it("downloads the whole file from fwaii.com when its ranges stall for 10 seconds", async () => {
      const serve = serveFiles(
        new Map([
          [EXE, RELEASE],
          [`${EXE}.blockmap`, blockmap(RELEASE, BLOCK)],
        ]),
      );
      const { github, mirror } = await sources({
        files: (request, response) =>
          request.headers.range === undefined
            ? serve(request, response)
            : hang()(request, response),
      });
      const harness = makeUpdater({ github, mirror, files: [{ name: EXE, data: RELEASE }] });
      await using _ = harness;
      previousInstaller(harness.cacheDir);
      const download = downloadUpdateMirrorFirst(harness.updater, harness.options);
      const range = await mirror.next(mirrorPath);
      expect(range.headers.range).toMatch(/^bytes=/);
      harness.options.clock.advance(10_000);
      await range.aborted;
      await download;
      expect(harness.events).toEqual(["update-downloaded"]);
      const full = fileRequests(mirror).at(-1);
      expect(full?.path).toBe(mirrorPath);
      expect(full?.headers.range).toBeUndefined();
      expect(paths(github)).toEqual([]);
      expect(harness.logs).toContain(
        `differential download of ${EXE} from fwaii.com stopped: no data`,
      );
    });

    it("downloads the whole file from fwaii.com when it has no blockmap", async () => {
      const { github, mirror } = await sources();
      const harness = makeUpdater({ github, mirror, files: [{ name: EXE, data: RELEASE }] });
      await using _ = harness;
      previousInstaller(harness.cacheDir);
      await downloadUpdateMirrorFirst(harness.updater, harness.options);
      expect(harness.events).toEqual(["update-downloaded"]);
      expect(paths(mirror)).toEqual([`${mirrorPath}.blockmap`, mirrorPath]);
      expect(fileRequests(mirror).at(-1)?.headers.range).toBeUndefined();
      expect(paths(github)).toEqual([]);
    });
  });
});

type FilterForArch = { filterFilesForArch<T>(files: T, isArm64Mac: boolean): T };

describe("file choice per platform", () => {
  type Arch = "arm64" | "x64";
  const withArch = <T>(arch: Arch, run: () => T): T => {
    // oxlint-disable-next-line t3code/no-global-process-runtime -- electron-updater's findFile reads process.arch itself.
    const original = process.arch;
    Object.defineProperty(process, "arch", { value: arch });
    try {
      return run();
    } finally {
      Object.defineProperty(process, "arch", { value: original });
    }
  };

  /** The files resolveFiles hands the platform updater while fwaii.com has every one of them. */
  async function routedFiles(names: ReadonlyArray<string>) {
    const github = await startServer();
    const mirror = await startServer((request, response) => {
      if (request.url?.endsWith("/latest.json")) {
        response.end(
          mirrorIndex(
            VERSION,
            names.map((name) => [name, 1] as const),
          ),
        );
        return;
      }
      response.writeHead(503).end();
    });
    servers.push(github, mirror);
    const harness = makeUpdater({
      github,
      mirror,
      files: names.map((name) => ({ name, data: Buffer.alloc(1) })),
    });
    const internals = harness.updater as unknown as {
      updateInfoAndProvider: {
        info: unknown;
        provider: { resolveFiles(info: unknown): Array<ResolvedUpdateFileInfo> };
      };
    };
    let seen: Array<ResolvedUpdateFileInfo> = [];
    const original = harness.updater.downloadUpdate.bind(harness.updater);
    harness.updater.downloadUpdate = () => {
      const { info, provider } = internals.updateInfoAndProvider;
      seen = provider.resolveFiles(info);
      return Promise.resolve([]);
    };
    await downloadUpdateMirrorFirst(harness.updater, harness.options);
    harness.updater.downloadUpdate = original;
    await harness[Symbol.asyncDispose]();
    return seen;
  }

  const mirrored = (name: string) => `/download/fwai/v${VERSION}/${name}`;
  const MAC = [
    `fwai-${VERSION}-arm64.zip`,
    `fwai-${VERSION}-arm64.dmg`,
    `fwai-${VERSION}-x64.zip`,
    `fwai-${VERSION}-x64.dmg`,
  ];

  it.each([
    ["an Apple silicon Mac (Intel builds under Rosetta too)", true, `fwai-${VERSION}-arm64.zip`],
    ["an Intel Mac", false, `fwai-${VERSION}-x64.zip`],
  ] as const)("picks the fwaii.com zip for %s", async (_, isArm64Mac, expected) => {
    const files = await routedFiles(MAC);
    const zip = findFile(
      (MacUpdater as unknown as FilterForArch).filterFilesForArch(files, isArm64Mac),
      "zip",
      ["pkg", "dmg"],
    );
    expect(zip?.url.pathname).toBe(mirrored(expected));
  });

  it.each(["x64", "arm64"] as const)("picks the fwaii.com exe for Windows %s", async (arch) => {
    const files = await routedFiles([`fwai-${VERSION}-x64.exe`, `fwai-${VERSION}-arm64.exe`]);
    const exe = withArch(arch, () => findFile(files, "exe"));
    expect(exe?.url.pathname).toBe(mirrored(`fwai-${VERSION}-${arch}.exe`));
  });

  it.each([
    ["x64", "fwai-x86_64.AppImage"],
    ["arm64", "fwai-arm64.AppImage"],
  ] as const)("picks the fwaii.com AppImage for Linux %s", async (arch, name) => {
    const files = await routedFiles([
      name,
      `fwai-${VERSION}-${arch === "x64" ? "amd64" : arch}.deb`,
    ]);
    const appImage = withArch(arch, () => findFile(files, "AppImage", ["rpm", "deb", "pacman"]));
    expect(appImage?.url.pathname).toBe(mirrored(name));
  });
});
