// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Exercises the settle helpers on temp folders with node:fs and a reader child process.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { isOwnLock, replaceFile, resolveInside, sha1Hex, StaleFileError } from "./atomicFile.ts";
import { CONFLICT_COPY_MAX_AGE_MS, makeConflictCopyStore } from "./conflictCopies.ts";
import {
  CONFLICT_REF_MAX_AGE_MS,
  pruneConflictBranches,
  saveConflictBranch,
} from "./gitAdapter.ts";

let dir: string;

beforeEach(() => {
  dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fwai-settle-files-"));
});
afterEach(() => {
  NodeFS.rmSync(dir, { recursive: true, force: true });
});

/**
 * A child process that reads `file` in a tight loop until its stdin closes and reports how often
 * it was missing; resolves `ready` once it reads.
 */
const watchForGaps = (file: string) => {
  const child = NodeChildProcess.spawn(
    process.execPath,
    [
      "-e",
      `const fs = require("node:fs"); let gaps = 0; let open = true;
       process.stdin.on("end", () => { open = false; }).resume();
       const spin = () => { for (let i = 0; i < 2000; i++) { try { fs.readFileSync(process.argv[1]); } catch { gaps++; } }
         if (open) setImmediate(spin); else process.stdout.write("gaps " + gaps); };
       process.stdout.write("ready\\n"); spin();`,
      file,
    ],
    { stdio: ["pipe", "pipe", "inherit"] },
  );
  let out = "";
  let markReady: () => void = () => undefined;
  const ready = new Promise<void>((resolve) => (markReady = resolve));
  child.stdout.on("data", (chunk) => {
    out += String(chunk);
    if (out.includes("ready")) markReady();
  });
  const gaps = new Promise<number>((resolve) =>
    child.on("exit", () => resolve(Number(/gaps (\d+)/.exec(out)?.[1] ?? Number.NaN))),
  );
  return { ready, gaps, stop: () => child.stdin.end() };
};

const settleRepeatedly = async (file: string, swap: (bytes: Buffer, expected: string) => void) => {
  const reader = watchForGaps(file);
  await reader.ready;
  for (let round = 0; round < 400; round++) {
    swap(Buffer.from(`version ${round}\n`), sha1Hex(NodeFS.readFileSync(file)));
  }
  reader.stop();
  return reader.gaps;
};

describe("replacing a file", () => {
  it("never leaves the file missing for a reader on the same machine", async () => {
    const file = NodePath.join(dir, "gen.ts");
    NodeFS.writeFileSync(file, "start\n");
    const gaps = await settleRepeatedly(file, (bytes, expected) =>
      replaceFile({ absolutePath: file, expectedDigest: expected, bytes }),
    );
    expect(await gaps).toBe(0);
    expect(NodeFS.readdirSync(dir)).toEqual(["gen.ts"]);
  });

  it("refuses when the file changed since the conflict was reported", () => {
    const file = NodePath.join(dir, "a.txt");
    NodeFS.writeFileSync(file, "new\n");
    expect(() =>
      replaceFile({
        absolutePath: file,
        expectedDigest: sha1Hex(Buffer.from("old\n")),
        bytes: Buffer.from("x"),
      }),
    ).toThrow(StaleFileError);
    expect(NodeFS.readFileSync(file, "utf8")).toBe("new\n");
    expect(NodeFS.readdirSync(dir)).toEqual(["a.txt"]);
  });

  it("swaps a git file in under git's own lock, which the git watchers ignore", () => {
    const gitDir = NodePath.join(dir, ".git");
    NodeFS.mkdirSync(gitDir);
    const index = NodePath.join(gitDir, "index");
    NodeFS.writeFileSync(index, "old");
    // A git command holding the lock wins: the swap waits for the next cycle.
    NodeFS.writeFileSync(`${index}.lock`, "");
    expect(() =>
      replaceFile({
        absolutePath: index,
        expectedDigest: sha1Hex(Buffer.from("old")),
        bytes: Buffer.from("new"),
      }),
    ).toThrow(/EEXIST/);
    expect(NodeFS.existsSync(`${index}.lock`)).toBe(true);
    NodeFS.rmSync(`${index}.lock`);
    replaceFile({
      absolutePath: index,
      expectedDigest: sha1Hex(Buffer.from("old")),
      bytes: Buffer.from("new"),
    });
    expect(NodeFS.readFileSync(index, "utf8")).toBe("new");
    expect(isOwnLock(`${index}.lock`)).toBe(false);
  });

  it("only resolves paths inside the folder", () => {
    expect(resolveInside(dir, "a/b.txt")).toBe(
      NodePath.join(NodeFS.realpathSync(dir), "a", "b.txt"),
    );
    for (const path of ["../x", "/etc/passwd", "a/../../x", ".", "a\\..\\..\\x"]) {
      expect(resolveInside(dir, path)).toBeNull();
    }
  });

  it("never follows a symlinked folder out of the synced folder", () => {
    const outside = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fwai-outside-"));
    try {
      NodeFS.writeFileSync(NodePath.join(outside, "authorized_keys"), "real keys\n");
      NodeFS.symlinkSync(outside, NodePath.join(dir, "sub"));
      expect(resolveInside(dir, "sub/authorized_keys")).toBeNull();
      // A symlink as the last segment is replaced, never followed.
      NodeFS.symlinkSync(NodePath.join(outside, "authorized_keys"), NodePath.join(dir, "link"));
      const leaf = resolveInside(dir, "link")!;
      expect(() =>
        replaceFile({ absolutePath: leaf, expectedDigest: null, bytes: Buffer.from("x") }),
      ).toThrow(StaleFileError);
      expect(NodeFS.readFileSync(NodePath.join(outside, "authorized_keys"), "utf8")).toBe(
        "real keys\n",
      );
    } finally {
      NodeFS.rmSync(outside, { recursive: true, force: true });
    }
  });

  it("treats a folder where no file was expected as changed, and a missing file as settled", () => {
    NodeFS.mkdirSync(NodePath.join(dir, "gen.ts"));
    expect(() =>
      replaceFile({
        absolutePath: NodePath.join(dir, "gen.ts"),
        expectedDigest: null,
        bytes: Buffer.from("x"),
      }),
    ).toThrow(StaleFileError);
    // Nothing there and nothing to write, even with no parent folder: nothing to do.
    replaceFile({
      absolutePath: NodePath.join(dir, "missing", "deep.txt"),
      expectedDigest: null,
      bytes: null,
    });
  });
});

describe("loser retention", () => {
  it("deletes conflict copies after 7 days", () => {
    let now = new Date("2026-12-01T00:00:00.000Z");
    const copies = makeConflictCopyStore(NodePath.join(dir, "copies"), () => now);
    const old = copies.save({
      bindingId: "bindingone",
      files: [{ path: "a.txt", bytes: Buffer.from("a") }],
    });
    now = new Date("2026-12-05T00:00:00.000Z");
    const recent = copies.save({
      bindingId: "bindingone",
      files: [{ path: "b.txt", bytes: Buffer.from("b") }],
    });
    now = new Date(Date.parse("2026-12-01T00:00:00.000Z") + CONFLICT_COPY_MAX_AGE_MS + 1);
    expect(copies.prune()).toBe(1);
    expect(copies.read("bindingone", old)).toBeNull();
    expect(copies.read("bindingone", recent)?.files[0]?.bytes?.toString()).toBe("b");
    expect(copies.read("bindingone", "../../etc")).toBeNull();
  });

  it("prunes fwai-conflict branches after 30 days", async () => {
    NodeChildProcess.execFileSync("git", ["init", "-q", dir]);
    const gitDir = NodePath.join(dir, ".git");
    const run = (...args: Array<string>) =>
      NodeChildProcess.execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
    run(
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.com",
      "commit",
      "--allow-empty",
      "-qm",
      "x",
    );
    const commit = run("rev-parse", "HEAD");
    const saved = new Date(2026, 10, 1, 9, 0, 0);
    const oldBranch = saveConflictBranch({
      gitDir,
      name: "main",
      commit,
      device: "mac",
      now: saved,
    });
    const newBranch = saveConflictBranch({
      gitDir,
      name: "main",
      commit,
      device: "mac",
      now: new Date(saved.getTime() + 20 * 24 * 60 * 60_000),
    });
    expect(oldBranch).toBe("fwai-conflict/main-mac-20261101-090000");
    const pruned = await pruneConflictBranches(
      gitDir,
      new Date(saved.getTime() + CONFLICT_REF_MAX_AGE_MS + 1000),
    );
    expect(pruned).toEqual([`refs/heads/${oldBranch}`]);
    expect(NodeFS.existsSync(NodePath.join(gitDir, "refs", "heads", ...newBranch.split("/")))).toBe(
      true,
    );
    // A branch someone checked out stays, however old.
    const checkedOut = saveConflictBranch({
      gitDir,
      name: "old",
      commit,
      device: "mac",
      now: saved,
    });
    run("checkout", "-q", checkedOut);
    expect(
      await pruneConflictBranches(
        gitDir,
        new Date(saved.getTime() + CONFLICT_REF_MAX_AGE_MS + 1000),
      ),
    ).toEqual([]);
  });
});
