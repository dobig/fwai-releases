// oxlint-disable effecttsgo/node-builtin-import -- Puts a fake Mutagen binary on disk.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import { fwaiSyncBackendEnv, syncRunsInServer } from "./syncLocation.ts";

const roots: Array<string> = [];
const resources = () => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fwai-sync-location-"));
  roots.push(root);
  NodeFS.mkdirSync(NodePath.join(root, "mutagen"));
  NodeFS.writeFileSync(NodePath.join(root, "mutagen", "mutagen"), "", { mode: 0o755 });
  NodeFS.writeFileSync(NodePath.join(root, "mutagen", "mutagen.exe"), "");
  return root;
};

afterEach(() => {
  for (const root of roots.splice(0)) NodeFS.rmSync(root, { recursive: true, force: true });
});

describe("where cloud sync runs", () => {
  it("runs in the local server by default on macOS, Linux and Windows", () => {
    expect(syncRunsInServer({}, "darwin")).toBe(true);
    expect(syncRunsInServer({}, "linux")).toBe(true);
    expect(syncRunsInServer({}, "win32")).toBe(true);
    expect(syncRunsInServer({}, "freebsd")).toBe(false);
  });

  it("follows an explicit switch on every platform", () => {
    for (const platform of ["darwin", "linux", "win32"] as const) {
      expect(syncRunsInServer({ T3CODE_FWAI_SYNC_IN_SERVER: "1" }, platform)).toBe(true);
      expect(syncRunsInServer({ T3CODE_FWAI_SYNC_IN_SERVER: "0" }, platform)).toBe(false);
    }
  });

  it("always tells the local server, so both never sync at once", () => {
    const resourcesPath = resources();
    const app = { platform: "darwin" as const, isPackaged: true, resourcesPath };
    expect(fwaiSyncBackendEnv(app, { T3CODE_FWAI_SYNC_IN_SERVER: "0" })).toEqual({
      T3CODE_FWAI_SYNC_IN_SERVER: "0",
      T3CODE_FWAI_MUTAGEN_PATH: undefined,
    });
    expect(fwaiSyncBackendEnv(app, {})).toEqual({
      T3CODE_FWAI_SYNC_IN_SERVER: "1",
      T3CODE_FWAI_MUTAGEN_PATH: NodePath.join(resourcesPath, "mutagen", "mutagen"),
    });
    // Linux packages carry Mutagen at the same `<resources>/mutagen/mutagen`.
    expect(fwaiSyncBackendEnv({ ...app, platform: "linux" }, {})).toEqual({
      T3CODE_FWAI_SYNC_IN_SERVER: "1",
      T3CODE_FWAI_MUTAGEN_PATH: NodePath.join(resourcesPath, "mutagen", "mutagen"),
    });
    expect(
      fwaiSyncBackendEnv({ ...app, platform: "linux" }, { T3CODE_FWAI_SYNC_IN_SERVER: "0" }),
    ).toEqual({ T3CODE_FWAI_SYNC_IN_SERVER: "0", T3CODE_FWAI_MUTAGEN_PATH: undefined });
    // Windows packages carry `mutagen.exe`, with the ssh.exe shim beside it.
    expect(fwaiSyncBackendEnv({ ...app, platform: "win32" }, {})).toEqual({
      T3CODE_FWAI_SYNC_IN_SERVER: "1",
      T3CODE_FWAI_MUTAGEN_PATH: NodePath.join(resourcesPath, "mutagen", "mutagen.exe"),
    });
    expect(
      fwaiSyncBackendEnv({ ...app, platform: "win32" }, { T3CODE_FWAI_SYNC_IN_SERVER: "0" }),
    ).toEqual({ T3CODE_FWAI_SYNC_IN_SERVER: "0", T3CODE_FWAI_MUTAGEN_PATH: undefined });
    // Turned on where the server cannot sync, it reports why; the app does not sync either.
    expect(
      fwaiSyncBackendEnv({ ...app, platform: "freebsd" }, { T3CODE_FWAI_SYNC_IN_SERVER: "1" })
        .T3CODE_FWAI_SYNC_IN_SERVER,
    ).toBe("1");
  });
});
