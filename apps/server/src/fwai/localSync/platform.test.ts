// oxlint-disable effecttsgo/node-builtin-import -- Windows' data directory is a real folder on disk.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { syncPlatformFor, WSL_SYNC_UNSUPPORTED_REASON } from "./platform.ts";

const host = (platform: NodeJS.Platform, env: NodeJS.ProcessEnv = {}, kernelRelease = "6.8.0") =>
  syncPlatformFor({ platform, env, kernelRelease });

describe("syncPlatformFor", () => {
  it("syncs on macOS and Linux through Mutagen's Unix binary and a Unix socket shim", () => {
    for (const [name, platform] of [
      ["darwin", "macos"],
      ["linux", "linux"],
    ] as const) {
      const resolved = host(name);
      if (!resolved.supported) throw new Error(`${name} should sync`);
      expect(resolved.sync.platform).toBe(platform);
      expect(resolved.sync.mutagenBinaryName).toBe("mutagen");
      expect(resolved.sync.shimTransport).toBe("unix-socket");
      const files = resolved.sync.shimFiles({
        binDir: "/home/me/.fwai/fwai-sync/bin",
        nodeExecutable: "/opt/fwai/fwai",
        mutagenBinary: "/opt/fwai/resources/mutagen/mutagen",
      });
      expect(files.map((file) => file.name)).toEqual(["fwai-sync-shim.cjs", "ssh", "scp"]);
      for (const file of files.slice(1)) {
        if (!("content" in file)) throw new Error("launchers are written, not copied");
        expect(file.executable).toBe(true);
        expect(file.content.startsWith("#!/bin/sh\n")).toBe(true);
        expect(file.content).toContain(
          `'/home/me/.fwai/fwai-sync/bin/fwai-sync-shim.cjs' ${file.name} "$@"`,
        );
      }
    }
  });

  it("syncs on Windows through mutagen.exe, the bundled ssh.exe and loopback TCP", () => {
    const resolved = host("win32");
    if (!resolved.supported) throw new Error("Windows should sync");
    expect(resolved.sync.platform).toBe("windows");
    expect(resolved.sync.mutagenBinaryName).toBe("mutagen.exe");
    expect(resolved.sync.shimTransport).toBe("loopback-tcp");
    const files = resolved.sync.shimFiles({
      binDir: String.raw`C:\Users\张 三\AppData\Roaming\fwai\fwai-sync\bin`,
      nodeExecutable: String.raw`C:\Program Files\fwai\fwai.exe`,
      mutagenBinary: String.raw`C:\Program Files\fwai\resources\mutagen\mutagen.exe`,
    });
    expect(files).toEqual([
      { name: "ssh.exe", copyFrom: String.raw`C:\Program Files\fwai\resources\mutagen\ssh.exe` },
      { name: "scp.exe", copyFrom: String.raw`C:\Program Files\fwai\resources\mutagen\ssh.exe` },
    ]);
  });

  it("keeps Windows' Mutagen data in the real directory, with no link", () => {
    const resolved = host("win32");
    if (!resolved.supported) throw new Error("Windows should sync");
    const syncDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fwai-sync-win-"));
    try {
      // Far past the Unix socket cap: a named pipe does not care.
      const deep = NodePath.join(syncDir, "x".repeat(150));
      const dataDir = resolved.sync.mutagenDataDirectory(deep);
      expect(dataDir).toBe(NodePath.join(deep, "mutagen"));
      expect(NodeFS.lstatSync(dataDir).isDirectory()).toBe(true);
    } finally {
      NodeFS.rmSync(syncDir, { recursive: true, force: true });
    }
  });

  it("says why a server inside WSL does not sync", () => {
    expect(host("linux", { WSL_DISTRO_NAME: "Ubuntu" })).toEqual({
      supported: false,
      reason: WSL_SYNC_UNSUPPORTED_REASON,
    });
    expect(host("linux", {}, "5.15.153.1-microsoft-standard-WSL2").supported).toBe(false);
  });

  it("says why other systems do not sync", () => {
    expect(host("freebsd")).toEqual({
      supported: false,
      reason: "Cloud sync is not available on this computer yet.",
    });
  });
});
