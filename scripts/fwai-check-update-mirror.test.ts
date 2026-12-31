// oxlint-disable effecttsgo/node-builtin-import -- Runs the script against local HTTP servers.
import * as NodeChildProcess from "node:child_process";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { manifestFiles } from "./fwai-check-update-mirror.ts";

const VERSION = "1.0.37";
const FILES: Record<string, number> = {
  [`fwai-${VERSION}-arm64.zip`]: 2000,
  [`fwai-${VERSION}-arm64.zip.blockmap`]: 20,
  [`fwai-${VERSION}-x64.exe`]: 3000,
  [`fwai-${VERSION}-x64.exe.blockmap`]: 30,
  "fwai-x86_64.AppImage": 4000,
};
const MANIFESTS: Record<string, string> = {
  "latest-mac.yml": `version: ${VERSION}\nfiles:\n  - url: fwai-${VERSION}-arm64.zip\n    sha512: a\n    size: 2000\n  - url: fwai-${VERSION}-arm64.dmg\n    sha512: b\n    size: 2100\npath: fwai-${VERSION}-arm64.zip\n`,
  "latest.yml": `version: '${VERSION}'\nfiles:\n  - url: fwai-${VERSION}-x64.exe\n    sha512: c\n    size: 3000\n`,
  "latest-linux.yml": `version: ${VERSION}\nfiles:\n  - url: fwai-x86_64.AppImage\n    sha512: d\n    size: 4000\n    blockMapSize: 10\n  - url: fwai-${VERSION}-amd64.deb\n    sha512: e\n    size: 5000\n`,
};

interface Mirror {
  updates: Record<string, number> | undefined;
  sizes: Record<string, number>;
  ranges: boolean;
}

const servers: Array<NodeHttp.Server> = [];
afterEach(async () => {
  await Promise.all(
    servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))),
  );
});

async function listen(handler: NodeHttp.RequestListener) {
  const server = NodeHttp.createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as NodeNet.AddressInfo).port}/`;
}

async function run(mirror: Mirror, version = VERSION) {
  const github = await listen((request, response) => {
    const path = request.url ?? "";
    if (path === `/releases/tags/v${VERSION}`) {
      const assets = [
        ...Object.entries(FILES).map(([name, size]) => ({ name, size })),
        ...Object.keys(MANIFESTS).map((name) => ({ name, size: 1 })),
      ];
      response.end(JSON.stringify({ tag_name: `v${VERSION}`, assets }));
      return;
    }
    const manifest = MANIFESTS[path.replace(`/v${VERSION}/`, "")];
    if (manifest === undefined) response.writeHead(404).end();
    else response.end(manifest);
  });
  const site = await listen((request, response) => {
    const path = request.url ?? "";
    if (path === "/latest.json") {
      const updates =
        mirror.updates && Object.entries(mirror.updates).map(([name, size]) => ({ name, size }));
      response.end(JSON.stringify({ version: VERSION, assets: [], updates }));
      return;
    }
    const size = mirror.sizes[decodeURIComponent(path.replace(`/v${VERSION}/`, ""))];
    if (size === undefined) response.writeHead(404).end();
    else if (!mirror.ranges) response.writeHead(200, { "content-length": size }).end();
    else response.writeHead(206, { "content-range": `bytes 0-0/${size}` }).end("x");
  });
  const script = NodePath.join(import.meta.dirname, "fwai-check-update-mirror.ts");
  const args = [script, version, "--github-api-base", github, "--github-download-base", github];
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    NodeChildProcess.execFile(
      process.execPath,
      [...args, "--mirror-base", site],
      (error, stdout, stderr) =>
        resolve({ code: error === null ? 0 : (error.code as number), stdout, stderr }),
    );
  });
}

const complete = (): Mirror => ({ updates: { ...FILES }, sizes: { ...FILES }, ranges: true });

describe("fwai-check-update-mirror", () => {
  it("passes when every update file and blockmap is listed, sized and ranged", async () => {
    const result = await run(complete());
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    expect(result.stdout).toContain(`fwai-${VERSION}-arm64.zip.blockmap`);
    expect(result.stdout).not.toContain(".dmg");
    expect(result.stdout).not.toContain(".deb");
  });

  it("fails on a missing file", async () => {
    const mirror = complete();
    delete mirror.updates![`fwai-${VERSION}-x64.exe`];
    delete mirror.sizes[`fwai-${VERSION}-x64.exe`];
    const result = await run(mirror);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(`fwai-${VERSION}-x64.exe: missing from latest.json updates`);
    expect(result.stderr).toContain(`fwai-${VERSION}-x64.exe: not found on fwaii.com`);
  });

  it("fails on a size that differs from GitHub's", async () => {
    const mirror = complete();
    mirror.updates!["fwai-x86_64.AppImage"] = 3999;
    mirror.sizes["fwai-x86_64.AppImage"] = 3999;
    const result = await run(mirror);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(
      "fwai-x86_64.AppImage: latest.json lists 3999 bytes, GitHub has 4000",
    );
    expect(result.stderr).toContain(
      "fwai-x86_64.AppImage: fwaii.com has 3999 bytes, GitHub has 4000",
    );
  });

  it("fails when fwaii.com ignores Range", async () => {
    const result = await run({ ...complete(), ranges: false });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(
      `fwai-${VERSION}-arm64.zip: Range request answered 200, not 206`,
    );
  });

  it("fails when latest.json has no updates field", async () => {
    const result = await run({ ...complete(), updates: undefined });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("latest.json: has no updates field");
  });

  it("exits 2 when GitHub cannot be read", async () => {
    const result = await run(complete(), "9.9.9");
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("releases/tags/v9.9.9: answered 404");
  });

  it("reads electron-builder manifests", () => {
    expect(manifestFiles(MANIFESTS["latest-linux.yml"]!)).toEqual([
      { name: "fwai-x86_64.AppImage", size: 4000 },
      { name: `fwai-${VERSION}-amd64.deb`, size: 5000 },
    ]);
  });
});
