// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Builds real git repositories in temp folders for the settler.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { FwaiSyncSettleInput } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { readFileState, sha1Hex } from "../../sync/settle/atomicFile.ts";
import { makeConflictCopyStore } from "../../sync/settle/conflictCopies.ts";
import { applyWrites, readSide } from "../../sync/settle/sideSettle.ts";
import { resolveConflicts } from "../conflictResolver.ts";
import { makeAncestorCache } from "./ancestorCache.ts";
import {
  type CloudSide,
  CloudSettleUnsupported,
  type MutagenConflict,
  settleConflicts,
} from "./conflictSettler.ts";
import { canonicalIndexHash } from "../../sync/settle/gitAdapter.ts";

const BINDING = "bindingone";
const NOW = new Date("2026-12-17T10:00:00.000Z");
const LONG_AGO = new Date("2001-02-01T00:00:00.000Z");
let dir: string;
let mac: string;
let cloud: string;
let origin: string;

const git = (cwd: string, ...args: Array<string>) =>
  NodeChildProcess.execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.com",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.com",
    },
  });

const write = (root: string, path: string, content: string) => {
  NodeFS.mkdirSync(NodePath.dirname(NodePath.join(root, path)), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(root, path), content);
};
const read = (root: string, path: string) => NodeFS.readFileSync(NodePath.join(root, path));
const digest = (root: string, path: string) => sha1Hex(read(root, path));

/** Copies `path` from one side to the other, as Mutagen does with changes that do not clash. */
const carry = (from: string, to: string, path: string) => {
  const target = NodePath.join(to, path);
  // Git objects are read-only and never change: copy only the missing ones.
  if (path.endsWith("objects")) {
    NodeFS.cpSync(NodePath.join(from, path), target, { recursive: true, force: false });
    return;
  }
  NodeFS.rmSync(target, { recursive: true, force: true });
  NodeFS.cpSync(NodePath.join(from, path), target, { recursive: true });
};

const cloudCopies = () => makeConflictCopyStore(NodePath.join(dir, "cloud-state"));

// Every call goes through the wire contract, as the environment server decodes it.
const decodeSettle = Schema.decodeUnknownSync(FwaiSyncSettleInput);

const cloudSide = (beforeApply?: () => void): CloudSide => ({
  read: async (paths) => {
    const input = decodeSettle({ op: "read", bindingId: BINDING, paths });
    return readSide(cloud, input.op === "read" ? input.paths : []);
  },
  apply: async (writes) => {
    const input = decodeSettle({ op: "apply", bindingId: BINDING, writes });
    beforeApply?.();
    return applyWrites(
      { side: "cloud", root: cloud, bindingId: BINDING, copies: cloudCopies(), now: () => NOW },
      (input.op === "apply" ? input.writes : []).map((entry) => ({
        ...entry,
        content: entry.content === null ? null : Buffer.from(entry.content, "base64"),
      })),
    );
  },
});

const fileConflict = (
  path: string,
  ancestor: string | null,
  local: string | null,
  remote: string | null,
): MutagenConflict => {
  const entry = (value: string | null) => (value === null ? null : { kind: "file", digest: value });
  return {
    root: path,
    alphaChanges: [{ path, old: entry(ancestor), new: entry(local) }],
    betaChanges: [{ path, old: entry(ancestor), new: entry(remote) }],
  };
};

const context = (cache = makeAncestorCache(null)) => ({
  root: mac,
  bindingId: BINDING,
  device: "mac",
  copies: makeConflictCopyStore(NodePath.join(dir, "mac-state")),
  cache,
  now: () => NOW,
  cloud: cloudSide(),
});

beforeEach(() => {
  dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fwai-settle-"));
  origin = NodePath.join(dir, "origin.git");
  mac = NodePath.join(dir, "mac");
  cloud = NodePath.join(dir, "cloud");
  git(dir, "init", "-q", "--bare", "-b", "main", origin);
  const seed = NodePath.join(dir, "seed");
  git(dir, "clone", "-q", origin, seed);
  write(seed, "a.txt", "one\n");
  git(seed, "add", ".");
  git(seed, "commit", "-qm", "first");
  git(seed, "push", "-q", "origin", "HEAD:main");
  git(dir, "clone", "-q", "-b", "main", origin, mac);
  // The cloud starts as the synced copy of the computer's folder.
  NodeFS.cpSync(mac, cloud, { recursive: true });
  // Someone else pushes a second commit.
  write(seed, "b.txt", "two\n");
  git(seed, "add", ".");
  git(seed, "commit", "-qm", "second");
  git(seed, "push", "-q", "origin", "HEAD:main");
});

afterEach(() => {
  NodeFS.rmSync(dir, { recursive: true, force: true });
});

/**
 * The incident: `git pull` on the computer while the cloud's server refreshed its stale index
 * (stat data only). Both sides changed `.git/index`; everything else carried over.
 */
const replayIncident = () => {
  const ancestor = digest(mac, ".git/index");
  git(mac, "pull", "-q", "--ff-only");
  // The cloud's status poll rewrites stat data: Mutagen does not carry mtimes.
  NodeFS.utimesSync(NodePath.join(cloud, "a.txt"), NOW, LONG_AGO);
  git(cloud, "update-index", "--refresh");
  NodeFS.utimesSync(NodePath.join(cloud, "a.txt"), NOW, NOW);
  git(cloud, "update-index", "--really-refresh");
  expect(digest(cloud, ".git/index")).not.toBe(ancestor);
  // What did not clash reached the cloud: objects, the moved branch, the new file.
  for (const path of [".git/objects", ".git/refs/heads/main", ".git/ORIG_HEAD", "b.txt"]) {
    if (NodeFS.existsSync(NodePath.join(mac, path))) carry(mac, cloud, path);
  }
  return fileConflict(
    ".git/index",
    ancestor,
    digest(mac, ".git/index"),
    digest(cloud, ".git/index"),
  );
};

const status = (root: string) => git(root, "status", "--porcelain");

describe("settling the git incident", () => {
  it("the computer's pulled index wins inside run_on_local, and neither side shows phantom changes", async () => {
    const conflict = replayIncident();
    const outcome = await settleConflicts(context(), [conflict], true);
    expect(outcome.settled).toEqual([{ root: ".git/index", silent: false }]);
    expect(read(cloud, ".git/index").equals(read(mac, ".git/index"))).toBe(true);
    expect(status(mac)).toBe("");
    expect(status(cloud)).toBe("");
    // The cloud's index staged nothing new: no branch kept, nothing to report.
    expect(outcome.events).toEqual([]);
  });

  it("a manual pull on the computer wins too: the cloud only refreshed stat data", async () => {
    const cache = makeAncestorCache(null);
    const before = read(mac, ".git/index");
    cache.set(
      ".git/index",
      sha1Hex(before),
      (await canonicalIndexHash(NodePath.join(mac, ".git"), before))!,
    );
    const conflict = replayIncident();
    const outcome = await settleConflicts(context(cache), [conflict], false);
    expect(outcome.settled).toEqual([{ root: ".git/index", silent: true }]);
    expect(read(cloud, ".git/index").equals(read(mac, ".git/index"))).toBe(true);
    expect(status(cloud)).toBe("");
    expect(outcome.events).toEqual([]);
  });

  it("before: the old cloud-wins settlement left the computer with the stale index", async () => {
    replayIncident();
    resolveConflicts({
      localPath: mac,
      conflicts: [{ root: ".git/index", localChanges: [], cloudChanges: [] }],
      device: "mac",
      now: NOW,
    });
    // Mutagen then brings the cloud's index down.
    carry(cloud, mac, ".git/index");
    expect(status(mac)).not.toBe("");
  });

  it("a cloud index that staged something keeps it on a branch when the computer's wins", async () => {
    const conflict = replayIncident();
    write(cloud, "c.txt", "staged in the cloud\n");
    git(cloud, "add", "c.txt");
    const outcome = await settleConflicts(
      context(),
      [
        {
          ...conflict,
          betaChanges: [
            {
              ...conflict.betaChanges![0]!,
              new: { kind: "file", digest: digest(cloud, ".git/index") },
            },
          ],
        },
      ],
      true,
    );
    expect(read(cloud, ".git/index").equals(read(mac, ".git/index"))).toBe(true);
    expect(outcome.events).toEqual([
      expect.objectContaining({
        type: "git-diverged",
        winner: "local",
        savedBranches: [
          expect.objectContaining({ branch: expect.stringMatching(/^fwai-conflict\/index-mac-/) }),
        ],
      }),
    ]);
    const saved = outcome.events[0]!;
    if (saved.type !== "git-diverged") throw new Error("no branch");
    expect(
      git(cloud, "show", "--name-only", "--format=", saved.savedBranches[0]!.commit),
    ).toContain("c.txt");
  });

  it("refuses to push an index whose objects the cloud does not have yet", async () => {
    const ancestor = digest(mac, ".git/index");
    git(mac, "pull", "-q", "--ff-only");
    git(cloud, "update-index", "--really-refresh");
    write(cloud, "c.txt", "cloud\n");
    git(cloud, "add", "c.txt");
    const outcome = await settleConflicts(
      context(),
      [
        fileConflict(
          ".git/index",
          ancestor,
          digest(mac, ".git/index"),
          digest(cloud, ".git/index"),
        ),
      ],
      true,
    );
    expect(outcome.settled).toEqual([]);
    expect(status(cloud)).toContain("c.txt");
  });
});

describe("settling ordinary files", () => {
  it("inside run_on_local the computer's regenerated file wins; the cloud's goes outside the tree", async () => {
    write(mac, "gen.ts", "base\n");
    write(cloud, "gen.ts", "base\n");
    const ancestor = digest(mac, "gen.ts");
    write(mac, "gen.ts", "from the new schema\n");
    write(cloud, "gen.ts", "from the stale schema\n");
    const outcome = await settleConflicts(
      context(),
      [fileConflict("gen.ts", ancestor, digest(mac, "gen.ts"), digest(cloud, "gen.ts"))],
      true,
    );
    expect(read(cloud, "gen.ts").toString()).toBe("from the new schema\n");
    expect(outcome.events).toEqual([
      expect.objectContaining({
        type: "conflict-resolved",
        path: "gen.ts",
        savedAs: null,
        winner: "local",
        copy: expect.objectContaining({ side: "cloud" }),
      }),
    ]);
    const event = outcome.events[0]!;
    if (event.type !== "conflict-resolved" || event.copy === undefined) throw new Error("no copy");
    expect(cloudCopies().read(BINDING, event.copy.id)?.files[0]?.bytes?.toString()).toBe(
      "from the stale schema\n",
    );
    // Nothing new appeared in either folder.
    expect(NodeFS.readdirSync(cloud).filter((name) => name.startsWith("gen"))).toEqual(["gen.ts"]);
  });

  it("with no signal the cloud's version stays and the computer's is kept outside the tree", async () => {
    write(mac, "notes.md", "base\n");
    const ancestor = digest(mac, "notes.md");
    write(mac, "notes.md", "mine\n");
    write(cloud, "notes.md", "theirs\n");
    const settle = context();
    const outcome = await settleConflicts(
      settle,
      [fileConflict("notes.md", ancestor, digest(mac, "notes.md"), digest(cloud, "notes.md"))],
      false,
    );
    expect(read(mac, "notes.md").toString()).toBe("theirs\n");
    const event = outcome.events[0]!;
    expect(event).toMatchObject({ type: "conflict-resolved", winner: "cloud" });
    if (event.type !== "conflict-resolved" || event.copy === undefined) throw new Error("no copy");
    expect(settle.copies.read(BINDING, event.copy.id)?.files[0]?.bytes?.toString()).toBe("mine\n");
    expect(NodeFS.readdirSync(mac).filter((name) => name.startsWith("notes"))).toEqual([
      "notes.md",
    ]);
  });

  it("leaves a file that changed again since Mutagen reported it for the next cycle", async () => {
    write(mac, "x.txt", "mine\n");
    write(cloud, "x.txt", "theirs\n");
    const conflict = fileConflict("x.txt", null, digest(mac, "x.txt"), digest(cloud, "x.txt"));
    write(cloud, "x.txt", "theirs again\n");
    const outcome = await settleConflicts(context(), [conflict], false);
    expect(outcome.settled).toEqual([]);
    expect(read(mac, "x.txt").toString()).toBe("mine\n");
  });

  it("drops a losing FETCH_HEAD without a word", async () => {
    write(mac, ".git/FETCH_HEAD", "mac\n");
    write(cloud, ".git/FETCH_HEAD", "cloud\n");
    const outcome = await settleConflicts(
      context(),
      [
        fileConflict(
          ".git/FETCH_HEAD",
          null,
          digest(mac, ".git/FETCH_HEAD"),
          digest(cloud, ".git/FETCH_HEAD"),
        ),
      ],
      false,
    );
    expect(read(mac, ".git/FETCH_HEAD").toString()).toBe("cloud\n");
    expect(outcome.events).toEqual([]);
  });

  it("leaves folders on either side to the old way", async () => {
    const outcome = await settleConflicts(
      context(),
      [
        {
          root: "dir",
          alphaChanges: [{ path: "dir", old: null, new: { kind: "directory" } }],
          betaChanges: [{ path: "dir", old: null, new: { kind: "file", digest: "a".repeat(40) } }],
        },
      ],
      false,
    );
    expect(outcome.unsupported.map((conflict) => conflict.root)).toEqual(["dir"]);
  });
});

describe("settling git refs", () => {
  it("a fast-forward wins silently and keeps no branch", async () => {
    const ref = ".git/refs/heads/main";
    const ancestor = digest(mac, ref);
    git(mac, "pull", "-q", "--ff-only");
    carry(mac, cloud, ".git/objects");
    // The cloud rewrote the branch with the commit it had; the ancestor is not known here.
    const outcome = await settleConflicts(
      context(),
      [fileConflict(ref, null, digest(mac, ref), digest(cloud, ref))],
      false,
    );
    expect(ancestor).not.toBe(digest(mac, ref));
    expect(outcome.settled).toEqual([{ root: ref, silent: true }]);
    expect(read(cloud, ref).equals(read(mac, ref))).toBe(true);
    expect(git(cloud, "branch", "--list", "fwai-conflict/*")).toBe("");
  });

  it("diverged commits: the cloud's history stays and the computer's tip is kept as a branch", async () => {
    const ref = ".git/refs/heads/main";
    write(mac, "m.txt", "mac\n");
    git(mac, "add", ".");
    git(mac, "commit", "-qm", "mac");
    write(cloud, "c.txt", "cloud\n");
    git(cloud, "add", ".");
    git(cloud, "commit", "-qm", "cloud");
    carry(cloud, mac, ".git/objects");
    const lost = git(mac, "rev-parse", "HEAD").trim();
    const outcome = await settleConflicts(
      context(),
      [fileConflict(ref, null, digest(mac, ref), digest(cloud, ref))],
      false,
    );
    expect(read(mac, ref).equals(read(cloud, ref))).toBe(true);
    expect(outcome.events).toEqual([
      expect.objectContaining({
        type: "git-diverged",
        repo: "",
        winner: "cloud",
        savedBranches: [
          { branch: expect.stringMatching(/^fwai-conflict\/main-mac-/), commit: lost },
        ],
      }),
    ]);
  });
});

describe("reading a file's state", () => {
  it("is null for what is not a regular file", () => {
    expect(readFileState(NodePath.join(dir, "missing"))).toBeNull();
    expect(readFileState(dir)).toBeNull();
  });
});

describe("settling files that move together", () => {
  it("a database settles with its journals: one copy of the loser's three, no stray WAL", async () => {
    write(mac, "db/app.sqlite", "mac db");
    write(mac, "db/app.sqlite-wal", "mac uncommitted frames");
    write(cloud, "db/app.sqlite", "cloud checkpointed db");
    const settle = context();
    const outcome = await settleConflicts(
      settle,
      [
        fileConflict(
          "db/app.sqlite",
          null,
          digest(mac, "db/app.sqlite"),
          digest(cloud, "db/app.sqlite"),
        ),
      ],
      false,
    );
    // The cloud's database won; the computer's WAL must not replay onto it.
    expect(read(mac, "db/app.sqlite").toString()).toBe("cloud checkpointed db");
    expect(NodeFS.existsSync(NodePath.join(mac, "db/app.sqlite-wal"))).toBe(false);
    expect(outcome.removedLocally).toEqual(["db/app.sqlite-wal"]);
    expect(outcome.events).toEqual([
      expect.objectContaining({ type: "conflict-resolved", path: "db/app.sqlite", database: true }),
    ]);
    const event = outcome.events[0]!;
    if (event.type !== "conflict-resolved" || event.copy === undefined) throw new Error("no copy");
    const kept = settle.copies.read(BINDING, event.copy.id)!;
    expect(kept.files.map((file) => [file.path, file.bytes?.toString() ?? null])).toEqual([
      ["db/app.sqlite", "mac db"],
      ["db/app.sqlite-wal", "mac uncommitted frames"],
      ["db/app.sqlite-journal", null],
    ]);
  });

  it("the computer's database wins inside run_on_local and the cloud's triplet is kept together", async () => {
    write(mac, "app.db", "mac db");
    write(cloud, "app.db", "cloud db");
    write(cloud, "app.db-journal", "cloud journal");
    const outcome = await settleConflicts(
      context(),
      [fileConflict("app.db", null, digest(mac, "app.db"), digest(cloud, "app.db"))],
      true,
    );
    expect(read(cloud, "app.db").toString()).toBe("mac db");
    expect(NodeFS.existsSync(NodePath.join(cloud, "app.db-journal"))).toBe(false);
    const event = outcome.events[0]!;
    if (event.type !== "conflict-resolved" || event.copy === undefined) throw new Error("no copy");
    expect(event.copy.side).toBe("cloud");
    expect(
      cloudCopies()
        .read(BINDING, event.copy.id)!
        .files.map((file) => file.path),
    ).toEqual(["app.db", "app.db-wal", "app.db-journal"]);
  });

  it("a database deep in the folder settles: its path keys the group on the wire", async () => {
    const database = "packages/my-feature-service/data/development-fixtures/local-cache.sqlite";
    write(mac, database, "mac db");
    write(cloud, database, "cloud db");
    write(mac, "gen.ts", "mac output");
    write(cloud, "gen.ts", "cloud output");
    const outcome = await settleConflicts(
      context(),
      [
        fileConflict(database, null, digest(mac, database), digest(cloud, database)),
        fileConflict("gen.ts", null, digest(mac, "gen.ts"), digest(cloud, "gen.ts")),
      ],
      true,
    );
    expect(read(cloud, database).toString()).toBe("mac db");
    expect(read(cloud, "gen.ts").toString()).toBe("mac output");
    expect(outcome.settled.map((entry) => entry.root).toSorted()).toEqual(["gen.ts", database]);
  });

  it("a journal the cloud wrote after it was read leaves its database untouched", async () => {
    write(mac, "app.sqlite", "mac db");
    write(cloud, "app.sqlite", "cloud db");
    write(cloud, "app.sqlite-wal", "cloud frames");
    const settle = {
      ...context(),
      cloud: cloudSide(() =>
        NodeFS.appendFileSync(NodePath.join(cloud, "app.sqlite-wal"), " and one more"),
      ),
    };
    const outcome = await settleConflicts(
      settle,
      [fileConflict("app.sqlite", null, digest(mac, "app.sqlite"), digest(cloud, "app.sqlite"))],
      true,
    );
    expect(read(cloud, "app.sqlite").toString()).toBe("cloud db");
    expect(read(cloud, "app.sqlite-wal").toString()).toBe("cloud frames and one more");
    expect(outcome.settled).toEqual([]);
    expect(outcome.events).toEqual([]);
    expect(NodeFS.existsSync(NodePath.join(dir, "cloud-state"))).toBe(false);
  });

  it("a database whose own conflict changed again is left whole, though its journal's is ready", async () => {
    write(mac, "app.sqlite", "mac db");
    write(cloud, "app.sqlite", "cloud db");
    write(mac, "app.sqlite-wal", "mac frames");
    write(cloud, "app.sqlite-wal", "cloud frames");
    const conflicts = [
      fileConflict("app.sqlite", null, digest(mac, "app.sqlite"), digest(cloud, "app.sqlite")),
      fileConflict(
        "app.sqlite-wal",
        null,
        digest(mac, "app.sqlite-wal"),
        digest(cloud, "app.sqlite-wal"),
      ),
    ];
    // The computer's app wrote its database again after Mutagen reported the conflict.
    write(mac, "app.sqlite", "mac db, newer");
    const outcome = await settleConflicts(context(), conflicts, false);
    expect(read(mac, "app.sqlite").toString()).toBe("mac db, newer");
    expect(read(mac, "app.sqlite-wal").toString()).toBe("mac frames");
    expect(outcome.settled).toEqual([]);
    expect(outcome.unsupported).toEqual([]);
  });

  it("a merge state file that is itself a conflict settles once, as its own", async () => {
    const conflict = replayIncident();
    const mergeHead = ".git/MERGE_HEAD";
    const ancestor = `${git(cloud, "rev-parse", "HEAD").trim()}\n`;
    write(cloud, mergeHead, `${git(mac, "rev-parse", "HEAD").trim()}\n`);
    // The computer finished its merge (no MERGE_HEAD); the cloud's changed.
    const outcome = await settleConflicts(
      context(),
      [
        conflict,
        fileConflict(mergeHead, sha1Hex(Buffer.from(ancestor)), null, digest(cloud, mergeHead)),
      ],
      true,
    );
    expect(NodeFS.existsSync(NodePath.join(cloud, mergeHead))).toBe(false);
    expect(outcome.settled.map((entry) => entry.root).toSorted()).toEqual([
      ".git/MERGE_HEAD",
      ".git/index",
    ]);
  });

  it("an unfinished merge only the losing side was in goes with it", async () => {
    const conflict = replayIncident();
    write(cloud, ".git/MERGE_HEAD", `${git(cloud, "rev-parse", "HEAD").trim()}\n`);
    write(cloud, ".git/rebase-merge/head-name", "refs/heads/main\n");
    await settleConflicts(context(), [conflict], true);
    expect(NodeFS.existsSync(NodePath.join(cloud, ".git/MERGE_HEAD"))).toBe(false);
    expect(NodeFS.existsSync(NodePath.join(cloud, ".git/rebase-merge"))).toBe(false);
    expect(status(cloud)).toBe("");
  });
});

describe("when the cloud cannot settle", () => {
  const conflict = () => {
    write(mac, "notes.md", "mine\n");
    write(cloud, "notes.md", "theirs\n");
    return fileConflict("notes.md", null, digest(mac, "notes.md"), digest(cloud, "notes.md"));
  };

  it("a dropped link leaves the conflict for the next cycle instead of the cloud winning", async () => {
    const pending = conflict();
    const failing = {
      ...context(),
      cloud: {
        read: async () => Promise.reject(new Error("the link dropped")),
        apply: async () => Promise.reject(new Error("the link dropped")),
      },
    };
    await expect(settleConflicts(failing, [pending], true)).rejects.toThrow("the link dropped");
    expect(read(mac, "notes.md").toString()).toBe("mine\n");
  });

  it("an environment without fwai.sync.settle settles the old way", async () => {
    const pending = conflict();
    const old = {
      ...context(),
      cloud: {
        read: async () => Promise.reject(new CloudSettleUnsupported("no such method")),
        apply: async () => Promise.reject(new CloudSettleUnsupported("no such method")),
      },
    };
    const outcome = await settleConflicts(old, [pending], false);
    expect(outcome.unsupported.map((entry) => entry.root)).toEqual(["notes.md"]);
  });

  it("a push that fails after the computer swapped its own losers keeps those settled", async () => {
    write(mac, "a.md", "mine\n");
    write(cloud, "a.md", "theirs\n");
    write(mac, "b.md", "mine\n");
    write(cloud, "b.md", "theirs\n");
    const settleB = context();
    const outcome = await settleConflicts(
      {
        ...settleB,
        cloud: { read: cloudSide().read, apply: async () => Promise.reject(new Error("dropped")) },
      },
      [
        fileConflict("a.md", null, digest(mac, "a.md"), digest(cloud, "a.md")),
        fileConflict("b.md", null, digest(mac, "b.md"), digest(cloud, "b.md")),
      ],
      false,
    );
    expect(outcome.settled.map((entry) => entry.root)).toEqual(["a.md", "b.md"]);
    expect(outcome.unsupported).toEqual([]);
  });

  it("an index git cannot read here is never remembered as an ancestor", async () => {
    const cache = makeAncestorCache(null);
    write(mac, ".git/index", "not an index");
    write(cloud, ".git/index", "not one either");
    await settleConflicts(
      context(cache),
      [fileConflict(".git/index", null, digest(mac, ".git/index"), digest(cloud, ".git/index"))],
      false,
    );
    expect(cache.get(".git/index", digest(mac, ".git/index"))).toBeUndefined();
  });
});

describe("settling refs that name tags", () => {
  it("keeps the commit an annotated tag points at, never the tag object, as a branch", async () => {
    const ref = ".git/refs/tags/v1";
    write(mac, "m.txt", "mac\n");
    git(mac, "add", ".");
    git(mac, "commit", "-qm", "mac");
    git(mac, "tag", "-a", "v1", "-m", "mac's v1");
    write(cloud, "c.txt", "cloud\n");
    git(cloud, "add", ".");
    git(cloud, "commit", "-qm", "cloud");
    git(cloud, "tag", "-a", "v1", "-m", "cloud's v1");
    carry(mac, cloud, ".git/objects");
    carry(cloud, mac, ".git/objects");
    const lostCommit = git(mac, "rev-parse", "v1^{commit}").trim();
    const outcome = await settleConflicts(
      context(),
      [fileConflict(ref, null, digest(mac, ref), digest(cloud, ref))],
      false,
    );
    const event = outcome.events.find((entry) => entry.type === "git-diverged");
    if (event?.type !== "git-diverged") throw new Error("no branch kept");
    expect(event.savedBranches.map((saved) => saved.commit)).toEqual([lostCommit]);
    expect(git(mac, "cat-file", "-t", event.savedBranches[0]!.branch).trim()).toBe("commit");
  });
});
