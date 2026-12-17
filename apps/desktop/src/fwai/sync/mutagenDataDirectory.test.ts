// oxlint-disable effecttsgo/node-builtin-import -- Exercises real symlinks in a temporary directory.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import { resolveMutagenDataDirectory } from "./syncRuntime.ts";

const roots: Array<string> = [];
// macOS's tmpdir is deep; the link directory itself needs a short base.
const tempRoot = (base = NodeOS.tmpdir()) => {
  const root = NodeFS.mkdtempSync(NodePath.join(base, "fwai-mdd-"));
  roots.push(root);
  return root;
};

afterEach(() => {
  for (const root of roots.splice(0)) NodeFS.rmSync(root, { recursive: true, force: true });
});

describe("resolveMutagenDataDirectory", () => {
  it("uses the real directory when the daemon socket path fits", () => {
    const syncDir = NodePath.join(tempRoot(), "s");
    expect(resolveMutagenDataDirectory(syncDir, tempRoot())).toBe(
      NodePath.join(syncDir, "mutagen"),
    );
  });

  it("links a deep directory from a short private one, stably across starts", () => {
    const syncDir = NodePath.join(tempRoot(), "d".repeat(120), "fwai-sync");
    const tmp = tempRoot("/tmp");
    const first = resolveMutagenDataDirectory(syncDir, tmp);
    expect(first).not.toBe(NodePath.join(syncDir, "mutagen"));
    expect(Buffer.byteLength(NodePath.join(first, "daemon", "daemon.sock"))).toBeLessThanOrEqual(
      100,
    );
    expect(NodeFS.realpathSync(first)).toBe(NodeFS.realpathSync(NodePath.join(syncDir, "mutagen")));
    expect(NodeFS.statSync(NodePath.dirname(first)).mode & 0o077).toBe(0);
    expect(resolveMutagenDataDirectory(syncDir, tmp)).toBe(first);
  });

  it("refuses a link directory that others can write", () => {
    const tmp = tempRoot();
    const uid = process.getuid?.() ?? 0;
    NodeFS.mkdirSync(NodePath.join(tmp, `fwai-sync-${uid}`), { mode: 0o777 });
    NodeFS.chmodSync(NodePath.join(tmp, `fwai-sync-${uid}`), 0o777);
    const syncDir = NodePath.join(tempRoot(), "d".repeat(120));
    expect(() => resolveMutagenDataDirectory(syncDir, tmp)).toThrow(/private/);
  });
});
