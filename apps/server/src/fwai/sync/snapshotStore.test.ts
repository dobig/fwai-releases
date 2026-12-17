// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Builds real folders to snapshot.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { makeSnapshotStore, SnapshotStoreError } from "./snapshotStore.ts";

let base: string;
let workspace: string;
let storeDir: string;
let clock: Date;

const app = () => NodePath.join(workspace, "app");
const write = (relative: string, content: string, mtime?: Date) => {
  const path = NodePath.join(app(), relative);
  NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
  NodeFS.writeFileSync(path, content);
  if (mtime !== undefined) NodeFS.utimesSync(path, mtime, mtime);
};
const read = (relative: string) => NodeFS.readFileSync(NodePath.join(app(), relative), "utf8");
const makeStore = () =>
  makeSnapshotStore({
    storeDir,
    workspaceRoot: workspace,
    ignoreNames: new Set([".git", "node_modules"]),
    now: () => clock,
  });
const tick = (ms = 1_000) => {
  clock = new Date(clock.getTime() + ms);
};

beforeEach(() => {
  base = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fwai-sync-snap-"));
  workspace = NodePath.join(base, "workspace");
  storeDir = NodePath.join(base, "data", "fwai-snapshots");
  NodeFS.mkdirSync(app(), { recursive: true });
  clock = new Date("2026-12-13T10:00:00.000Z");
});
afterEach(() => {
  NodeFS.rmSync(base, { recursive: true, force: true });
});

describe("snapshot store", () => {
  it("hard-links files unchanged since the previous snapshot and copies changed ones", async () => {
    write("a.txt", "A1", new Date("2026-01-01T00:00:00Z"));
    write("src/b.txt", "B1", new Date("2026-01-01T00:00:00Z"));
    write("node_modules/x.js", "skip");
    write(".git/HEAD", "skip");
    const store = makeStore();
    const first = await store.create(app(), "turn");
    expect(first).toMatchObject({ created: true, snapshot: { files: 2, addedBytes: 4 } });

    tick();
    write("a.txt", "A2-longer");
    const second = await store.create(app(), "scheduled");
    expect(second.snapshot).toMatchObject({ files: 2, addedBytes: 9, reason: "scheduled" });

    const tree = (id: string) => NodePath.join(storeDir, id.split(".")[0]!, id.split(".")[1]!);
    const b1 = NodeFS.statSync(NodePath.join(tree(first.snapshot.id), "src/b.txt"));
    const b2 = NodeFS.statSync(NodePath.join(tree(second.snapshot.id), "src/b.txt"));
    expect(b2.ino).toBe(b1.ino);
    const a1 = NodeFS.statSync(NodePath.join(tree(first.snapshot.id), "a.txt"));
    const a2 = NodeFS.statSync(NodePath.join(tree(second.snapshot.id), "a.txt"));
    expect(a2.ino).not.toBe(a1.ino);
    expect(NodeFS.existsSync(NodePath.join(tree(first.snapshot.id), "node_modules"))).toBe(false);
    expect(NodeFS.existsSync(NodePath.join(tree(first.snapshot.id), ".git"))).toBe(false);
    // The store counts each distinct file once.
    expect(await store.storeBytes()).toBe(2 + 2 + 9);
  });

  it("keeps no copy when nothing changed, but notices a deletion", async () => {
    write("a.txt", "A");
    write("b.txt", "B");
    const store = makeStore();
    const first = await store.create(app(), "turn");
    tick();
    const same = await store.create(app(), "turn");
    expect(same).toEqual({ created: false, snapshot: first.snapshot });
    NodeFS.rmSync(NodePath.join(app(), "b.txt"));
    tick();
    expect((await store.create(app(), "turn")).created).toBe(true);
    expect((await store.list(app())).map((snapshot) => snapshot.files)).toEqual([1, 2]);
  });

  it("lists a file's distinct versions and restores one", async () => {
    write("notes.md", "v1");
    const store = makeStore();
    const v1 = await store.create(app(), "turn");
    tick();
    write("other.md", "o");
    await store.create(app(), "turn");
    tick();
    write("notes.md", "v2-");
    await store.create(app(), "turn");
    const versions = await store.fileVersions(app(), "notes.md");
    expect(versions.map((version) => version.size)).toEqual([3, 2]);
    expect(v1.created).toBe(true);

    write("notes.md", "broken by the agent");
    tick();
    const result = await store.restore(versions[1]!.snapshotId, ["notes.md"]);
    expect(result).toMatchObject({ restoredFiles: 1, removedFiles: 0 });
    expect(result.undoSnapshotId).not.toBeNull();
    expect(read("notes.md")).toBe("v1");
    expect(read("other.md")).toBe("o");
  });

  it("restores a whole folder to a point in time, removing later files, and can undo it", async () => {
    write("keep.txt", "k");
    write("src/a.txt", "a");
    write("node_modules/dep.js", "dep");
    const store = makeStore();
    const before = await store.create(app(), "turn");
    tick();
    NodeFS.rmSync(NodePath.join(app(), "src"), { recursive: true });
    write("added.txt", "new");
    write("keep.txt", "changed");
    tick();
    const result = await store.restore(before.snapshot.id);
    expect(result).toMatchObject({ restoredFiles: 2, removedFiles: 1 });
    expect(read("src/a.txt")).toBe("a");
    expect(read("keep.txt")).toBe("k");
    expect(NodeFS.existsSync(NodePath.join(app(), "added.txt"))).toBe(false);
    // Ignored folders are not history's to touch.
    expect(read("node_modules/dep.js")).toBe("dep");

    tick();
    await store.restore(result.undoSnapshotId!);
    expect(read("added.txt")).toBe("new");
    expect(read("keep.txt")).toBe("changed");
  });

  it("drops snapshots past the age and size limits but keeps each folder's newest", async () => {
    const store = makeStore();
    write("big.bin", "x".repeat(1_000));
    await store.create(app(), "scheduled");
    for (let day = 0; day < 3; day++) {
      clock = new Date(clock.getTime() + 86_400_000);
      write("big.bin", `${day}`.repeat(1_000), clock);
      await store.create(app(), "scheduled");
    }
    expect(await store.list(app())).toHaveLength(4);
    const byAge = await store.prune({ keepDays: 1, maxBytes: Number.MAX_SAFE_INTEGER });
    expect(byAge.removed).toHaveLength(2);
    const bySize = await store.prune({ keepDays: 30, maxBytes: 1_500 });
    expect(bySize.removed).toHaveLength(1);
    expect(await store.list(app())).toHaveLength(1);
    const tiny = await store.prune({ keepDays: 0, maxBytes: 0 });
    expect(tiny.removed).toHaveLength(0);
  });

  it("refuses paths outside the workspace and a store inside it", async () => {
    const store = makeStore();
    await expect(store.create(base, "manual")).rejects.toBeInstanceOf(SnapshotStoreError);
    await expect(store.create(workspace, "manual")).rejects.toThrow("not inside the workspace");
    write("a.txt", "a");
    const { snapshot } = await store.create(app(), "manual");
    await expect(store.restore(snapshot.id, ["../../etc/passwd"])).rejects.toThrow(
      "not inside the folder",
    );
    expect(store.covers(NodePath.join(app(), "src"))).toBe(true);
    expect(store.covers(base)).toBe(false);
    expect(() =>
      makeSnapshotStore({
        storeDir: NodePath.join(workspace, ".snapshots"),
        workspaceRoot: workspace,
        ignoreNames: new Set(),
      }),
    ).toThrow("must not be inside");
  });
});
