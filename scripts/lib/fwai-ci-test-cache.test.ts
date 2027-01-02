// oxlint-disable effecttsgo/node-builtin-import -- drives the CI cache script's file and lock handling against throwaway directories.
import { afterEach, describe, expect, it } from "vite-plus/test";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeZlib from "node:zlib";

import {
  type CacheContext,
  type CacheStats,
  failedVerifications,
  databaseProblem,
  FINGERPRINT_ENV,
  FINGERPRINT_FILES,
  flockLocker,
  mainRunProblems,
  mergeOwnResults,
  publish,
  readNewest,
  testCacheFingerprint,
  testCacheMode,
  trim,
  unlockedLocker,
  verifiedFiles,
  VP_CACHE_DIR,
} from "./fwai-ci-test-cache.ts";
import { fwaiPortableTestTasks } from "./fwai-portable-test-tasks.ts";

const repo = NodePath.resolve(import.meta.dirname, "../..");
const linux =
  NodeOS.type() === "Linux" && NodeChildProcess.spawnSync("flock", ["--version"]).status === 0;

const temps: Array<string> = [];
const temp = () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fwai-ci-test-cache-"));
  temps.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of temps.splice(0)) {
    NodeChildProcess.spawnSync("chmod", ["-R", "u+w", dir]);
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

const pr: CacheContext = {
  event: "pull_request",
  ref: "refs/pull/7/merge",
  repository: "dobig/fwai_code",
  headRepository: "dobig/fwai_code",
  baseRef: "main",
  pr: "7",
  switch: undefined,
};

describe("testCacheMode", () => {
  it("lets main write only, a same-repository PR read and write its own, and nobody else either", () => {
    const main = { ...pr, event: "push", ref: "refs/heads/main", headRepository: undefined };
    const cases: Array<[Partial<CacheContext>, string]> = [
      [main, "main"],
      [{ ...main, switch: "off" }, "main"],
      [{ ...main, ref: "refs/heads/feature" }, "none"],
      [{ ...main, ref: undefined }, "none"],
      [{}, "pr"],
      [{ switch: "" }, "pr"],
      [{ switch: "on" }, "pr"],
      [{ switch: "off" }, "none"],
      [{ switch: "OFF" }, "none"],
      [{ switch: "false" }, "none"],
      [{ headRepository: "someone/fwai_code" }, "none"],
      [{ headRepository: undefined }, "none"],
      [{ headRepository: "" }, "none"],
      [{ repository: undefined }, "none"],
      [{ baseRef: "release" }, "none"],
      [{ pr: undefined }, "none"],
      [{ pr: "../7" }, "none"],
      [{ pr: "0" }, "none"],
      [{ event: "pull_request_target" }, "none"],
      [{ event: "workflow_dispatch" }, "none"],
      [{ event: undefined }, "none"],
    ];
    for (const [change, mode] of cases) {
      const context = { ...pr, ...change };
      expect(testCacheMode(context).mode, JSON.stringify(change)).toBe(mode);
    }
    expect(testCacheMode(pr)).toMatchObject({ mode: "pr", pr: 7 });
  });
});

describe("mainRunProblems", () => {
  it("fails main when it reused anything, cannot tell, or passed without running every file", () => {
    const files = { files: 3, summary: true };
    expect(mainRunProblems({ ...files, hits: [], ran: ["a", "b", "c"] }, "success")).toEqual([]);
    expect(mainRunProblems({ ...files, hits: [], ran: ["a"] }, "failure")).toEqual([]);
    expect(mainRunProblems({ ...files, hits: ["a"], ran: ["b", "c"] }, "success")).toEqual([
      "main reused 1 cached results: a",
    ]);
    expect(mainRunProblems({ ...files, hits: ["a"], ran: ["b"] }, "failure")).toHaveLength(1);
    expect(mainRunProblems({ ...files, hits: [], ran: ["a", "b"] }, "success")).toEqual([
      "main ran 2 of 3 test files",
    ]);
    expect(mainRunProblems({}, "success")).toHaveLength(1);
    expect(mainRunProblems({ files: 3, summary: false }, "success")).toHaveLength(1);
  });
});

describe("verifiedFiles", () => {
  it("picks the hits scripts/test-cached.ts checks, only when every file passed", () => {
    const env = { GITHUB_RUN_ID: "52759438345", GITHUB_RUN_ATTEMPT: "1" };
    const hits = ["a.test.ts", "b.test.ts", "c.test.ts", "d.test.ts", "e.test.ts"];
    const picked = verifiedFiles({ hits, status: 0 }, 3, env);
    expect(picked).toHaveLength(3);
    expect(verifiedFiles({ hits: hits.toReversed(), status: 0 }, 3, env)).toEqual(picked);
    expect(verifiedFiles({ hits, status: 0 }, 3, { ...env, GITHUB_RUN_ATTEMPT: "2" })).not.toEqual(
      picked,
    );
    expect(verifiedFiles({ hits, status: 1 }, 3, env)).toEqual([]);
    expect(verifiedFiles({ hits: ["a.test.ts"], status: 0 }, 3, env)).toEqual(["a.test.ts"]);
  });
});

describe("testCacheFingerprint", () => {
  it("changes with every file, variable, tool and setting it covers, and only with those", () => {
    const root = temp();
    for (const file of [...FINGERPRINT_FILES, "node_modules/vite-plus/package.json", "other.ts"]) {
      NodeFS.mkdirSync(NodePath.dirname(NodePath.join(root, file)), { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(root, file),
        file.endsWith(".json") ? '{"version":"1.9.0"}' : "a",
      );
    }
    const browsers = NodePath.join(root, "apps/server/node_modules/playwright-core/browsers.json");
    const chromium = (revision: string) =>
      NodeFS.writeFileSync(
        browsers,
        JSON.stringify({
          browsers: [{ name: "chromium-headless-shell", revision, browserVersion: "156" }],
        }),
      );
    NodeFS.mkdirSync(NodePath.dirname(browsers), { recursive: true });
    chromium("1248");
    const versions: Record<string, string> = { node: "v26.14.0", vp: "vp v1.9.0", git: "git 2.34" };
    const env: NodeJS.ProcessEnv = { TZ: "UTC" };
    let settings = "--concurrency 8";
    const id = () =>
      testCacheFingerprint({ root, env, settings, version: (command) => versions[command] }).id;
    const base = id();
    expect(id()).toBe(base);
    const seen = new Set([base]);
    const changes = (what: string, change: () => void) => {
      change();
      const next = id();
      expect(seen.has(next), what).toBe(false);
      seen.add(next);
    };
    for (const file of FINGERPRINT_FILES) {
      changes(file, () => NodeFS.appendFileSync(NodePath.join(root, file), "b"));
    }
    changes("a fingerprinted file is deleted", () =>
      NodeFS.rmSync(NodePath.join(root, "vite.config.ts")),
    );
    for (const name of FINGERPRINT_ENV) changes(name, () => (env[name] = `${name}-changed`));
    for (const command of Object.keys(versions)) {
      changes(command, () => (versions[command] = `${versions[command]}.1`));
    }
    changes("vite-plus", () =>
      NodeFS.writeFileSync(
        NodePath.join(root, "node_modules/vite-plus/package.json"),
        '{"version":"1.9.1"}',
      ),
    );
    changes("chromium", () => chromium("1249"));
    changes("settings", () => (settings = "--concurrency 4"));

    const before = id();
    NodeFS.writeFileSync(NodePath.join(root, "other.ts"), "tracked by Vite Task instead");
    env.VITEST_MAX_WORKERS = "3";
    env.GITHUB_RUN_ID = "2";
    expect(id()).toBe(before);
  });
});

describe("fwaiPortableTestTasks", () => {
  it("runs `vp test run` as the same Vitest by a relative path only when asked", () => {
    const tasks = {
      server: {
        command: "T3_CACHED_TEST_INCLUDE=1 vp test run 'src/a.test.ts'",
        cwd: "apps/server",
      },
      root: { command: "vp test run 'scripts/b.test.ts'" },
      other: { command: 'node -e ""' },
    };
    expect(fwaiPortableTestTasks(tasks, {}, repo)).toBe(tasks);
    const portable = fwaiPortableTestTasks(tasks, { T3CODE_FWAI_PORTABLE_TESTS: "1" }, repo);
    expect(portable.other).toBe(tasks.other);
    expect(portable.server!.command).toMatch(
      /^T3_CACHED_TEST_INCLUDE=1 VP_VERSION=\d+\.\d+\.\d+ VITE_CACHE_PATH= node '\.\.\/\.\.\/node_modules\/\.pnpm\/vitest@[^/']+\/node_modules\/vitest\/vitest\.mjs' run 'src\/a\.test\.ts'$/,
    );
    expect(portable.root!.command).toMatch(
      /^VP_VERSION=\S+ VITE_CACHE_PATH= node 'node_modules\/\.pnpm\/vitest@/,
    );
    const vitest = /node '([^']+)'/.exec(portable.server!.command)![1]!;
    expect(NodeFS.existsSync(NodePath.join(repo, "apps/server", vitest))).toBe(true);
  });
});

// A database shaped like Vite Task's: task -> command key, command key -> recorded inputs.
function makeDb(file: string, tasks: Record<string, string>) {
  NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
  const db = new NodeSqlite.DatabaseSync(file);
  db.exec(
    "CREATE TABLE cache_entries (key BLOB PRIMARY KEY, value BLOB); CREATE TABLE task_fingerprints (key BLOB PRIMARY KEY, value BLOB);",
  );
  for (const [task, inputs] of Object.entries(tasks)) {
    db.prepare("INSERT INTO task_fingerprints VALUES (?, ?)").run(
      Buffer.from(`task:${task}`),
      Buffer.from(`command:${task}`),
    );
    db.prepare("INSERT INTO cache_entries VALUES (?, ?)").run(
      Buffer.from(`command:${task}`),
      Buffer.from(inputs),
    );
  }
  db.close();
  return file;
}

function entries(file: string) {
  const db = new NodeSqlite.DatabaseSync(file, { readOnly: true });
  const rows = db.prepare("SELECT key, value FROM cache_entries ORDER BY key").all() as Array<{
    key: Uint8Array;
    value: Uint8Array;
  }>;
  db.close();
  return Object.fromEntries(
    rows.map((row) => [
      Buffer.from(row.key).toString().slice("command:".length),
      Buffer.from(row.value).toString(),
    ]),
  );
}

const main = { fingerprint: "f1", kind: "main", shard: "1/2" };

function publishDb(
  root: string,
  tasks: Record<string, string>,
  options: Partial<typeof main> & { now?: number } = {},
) {
  const source = makeDb(NodePath.join(temp(), "cache.db"), tasks);
  return publish({
    root,
    db: source,
    fingerprint: options.fingerprint ?? main.fingerprint,
    kind: options.kind ?? main.kind,
    shard: options.shard ?? main.shard,
    run: "100/1",
    commit: "abc",
    ...(options.now ? { now: options.now } : {}),
  });
}

describe("publish and readNewest", () => {
  it("reads back the newest published copy, read-only in place and writable as the run's copy", () => {
    const root = temp();
    publishDb(root, { a: "old" }, { now: 1_700_000_000_000 });
    const { target } = publishDb(root, { a: "new" }, { now: 1_700_000_000_001 });
    expect(NodeFS.statSync(NodePath.join(target, "cache.db.zst")).mode & 0o222).toBe(0);
    expect(NodeFS.statSync(target).mode & 0o222).toBe(0);
    const read = readNewest(root, main, NodePath.join(temp(), "copy"), unlockedLocker);
    expect(read).toMatchObject({
      ok: true,
      source: target,
      manifest: { run: "100/1", commit: "abc" },
    });
    if (!read.ok) return;
    expect(entries(read.db)).toEqual({ a: "new" });
    NodeFS.accessSync(read.db, NodeFS.constants.W_OK);
  });

  it("keeps one PR's results from every other PR and from main", () => {
    const root = temp();
    publishDb(root, { a: "pr 7" }, { kind: "pr-7" });
    for (const kind of ["pr-8", "main"]) {
      expect(
        readNewest(root, { ...main, kind }, NodePath.join(temp(), "copy"), unlockedLocker),
      ).toEqual({
        ok: false,
        reason: "none published",
      });
    }
    expect(
      readNewest(root, { ...main, kind: "pr-7", fingerprint: "f2" }, temp(), unlockedLocker).ok,
    ).toBe(false);
    expect(
      readNewest(root, { ...main, kind: "pr-7", shard: "2/2" }, temp(), unlockedLocker).ok,
    ).toBe(false);
    expect(readNewest(root, { ...main, kind: "pr-7" }, temp(), unlockedLocker).ok).toBe(true);
  });

  it("treats a damaged, emptied, foreign or older-format copy as none and deletes the run's copy", () => {
    const rewriteManifest = (dir: string, change: Record<string, unknown>) => {
      const file = NodePath.join(dir, "manifest.json");
      const manifest = JSON.parse(NodeFS.readFileSync(file, "utf8"));
      NodeFS.writeFileSync(file, JSON.stringify({ ...manifest, ...change }));
    };
    // What the manifest says of a file put in place of the published database.
    const replaceDb = (dir: string, bytes: Buffer) => {
      NodeFS.writeFileSync(NodePath.join(dir, "cache.db.zst"), bytes);
      rewriteManifest(dir, {
        bytes: bytes.length,
        sha256: NodeCrypto.createHash("sha256").update(bytes).digest("hex"),
      });
    };
    const damage: Record<string, [(published: string) => void, string]> = {
      "a changed byte": [
        (dir) => {
          const db = NodePath.join(dir, "cache.db.zst");
          const bytes = NodeFS.readFileSync(db);
          bytes.writeUInt8(bytes.readUInt8(bytes.length - 10) ^ 0xff, bytes.length - 10);
          NodeFS.writeFileSync(db, bytes);
        },
        "checksum mismatch",
      ],
      "an empty file": [
        (dir) => NodeFS.writeFileSync(NodePath.join(dir, "cache.db.zst"), ""),
        "checksum mismatch",
      ],
      "a file that is not zstd, with a matching checksum": [
        (dir) => replaceDb(dir, Buffer.from("not compressed")),
        "cannot decompress it",
      ],
      "an empty database, with a matching checksum": [
        (dir) => replaceDb(dir, NodeZlib.zstdCompressSync(Buffer.alloc(0))),
        "unexpected database layout",
      ],
      "garbage that decompresses, with a matching checksum": [
        (dir) => replaceDb(dir, NodeZlib.zstdCompressSync(Buffer.alloc(8192, 7))),
        "unreadable database",
      ],
      "an older cache format": [(dir) => rewriteManifest(dir, { format: 0 }), "format 0, not 1"],
      "an older Vite Task database": [
        (dir) => rewriteManifest(dir, { vpCacheDir: "v23" }),
        "Vite Task database v23, not v24",
      ],
      "another cache's manifest": [
        (dir) => rewriteManifest(dir, { kind: "pr-9" }),
        "the manifest belongs to another cache",
      ],
      "an unreadable manifest": [
        (dir) => NodeFS.writeFileSync(NodePath.join(dir, "manifest.json"), "{"),
        "unreadable manifest",
      ],
      "no database": [
        (dir) => NodeFS.rmSync(NodePath.join(dir, "cache.db.zst")),
        "could not copy it",
      ],
    };
    for (const [what, [apply, reason]] of Object.entries(damage)) {
      const root = temp();
      const { target } = publishDb(root, { a: "x".repeat(10_000) });
      NodeChildProcess.spawnSync("chmod", ["-R", "u+w", target]);
      apply(target);
      const copy = NodePath.join(temp(), "copy");
      const read = readNewest(root, main, copy, unlockedLocker);
      expect(read.ok, what).toBe(false);
      if (!read.ok) expect(read.reason, what).toMatch(new RegExp(`^${reason}`));
      expect(NodeFS.existsSync(copy), what).toBe(false);
    }
  });

  it("finds a database that is not Vite Task's", () => {
    const dir = temp();
    expect(databaseProblem(makeDb(NodePath.join(dir, "ok.db"), { a: "1" }))).toBeUndefined();
    const other = new NodeSqlite.DatabaseSync(NodePath.join(dir, "other.db"));
    other.exec("CREATE TABLE cache_entries (key TEXT)");
    other.close();
    expect(databaseProblem(NodePath.join(dir, "other.db"))).toBe("unexpected database layout");
    NodeFS.writeFileSync(
      NodePath.join(dir, "junk.db"),
      "not a database at all, just text".repeat(200),
    );
    expect(databaseProblem(NodePath.join(dir, "junk.db"))).toMatch(
      /^unreadable database|corrupt database/,
    );
  });

  it("publishes nothing when the run's database is not one", () => {
    const root = temp();
    const db = NodePath.join(temp(), "cache.db");
    NodeFS.writeFileSync(db, "");
    expect(() => publish({ root, db, ...main, run: "1/1", commit: "c" })).toThrow();
    expect(readNewest(root, main, temp(), unlockedLocker)).toMatchObject({
      ok: false,
      reason: "none published",
    });
    expect(NodeFS.readdirSync(NodePath.join(root, ".staging"))).toEqual([]);
  });
});

describe("mergeOwnResults", () => {
  it("keeps main's entry unless it read a path this PR changed, and adds the PR's own new ones", () => {
    const dir = temp();
    const work = makeDb(NodePath.join(dir, "work.db"), {
      untouched: "main inputs apps/server/src/a.ts",
      touched: "main inputs apps/server/src/b.ts",
      mainOnly: "main inputs",
    });
    const own = makeDb(NodePath.join(dir, "own.db"), {
      untouched: "own inputs apps/server/src/a.ts",
      touched: "own inputs apps/server/src/b.ts",
      ownOnly: "own inputs",
    });
    expect(mergeOwnResults(work, own, ["apps/server/src/b.ts", "docs/x.md"])).toEqual({ taken: 2 });
    expect(entries(work)).toEqual({
      untouched: "main inputs apps/server/src/a.ts",
      touched: "own inputs apps/server/src/b.ts",
      mainOnly: "main inputs",
      ownOnly: "own inputs",
    });
  });
});

describe("trim", () => {
  const mb = 1024 * 1024;
  const size = (root: string, relative: string, bytes: number) => {
    const file = NodePath.join(root, relative, "pad");
    NodeChildProcess.spawnSync("chmod", ["u+w", NodePath.dirname(file)]);
    NodeFS.writeFileSync(file, Buffer.alloc(bytes));
  };

  it("removes replaced copies and leftovers, then PRs least recently published, then older snapshots", () => {
    const root = temp();
    const t = 1_700_000_000_000;
    const old = publishDb(root, { a: "1" }, { fingerprint: "old", now: t });
    const replaced = publishDb(root, { a: "1" }, { fingerprint: "new", now: t + 1 });
    const newest = publishDb(root, { a: "2" }, { fingerprint: "new", now: t + 2 });
    const pr7 = publishDb(root, { a: "1" }, { fingerprint: "new", kind: "pr-7", now: t + 3 });
    const pr8 = publishDb(root, { a: "1" }, { fingerprint: "new", kind: "pr-8", now: t + 5 });
    for (const dir of [old.target, newest.target, pr7.target, pr8.target]) {
      size(root, NodePath.relative(root, dir), 3 * mb);
    }
    NodeFS.mkdirSync(NodePath.join(root, ".staging", `${t}-killed`), { recursive: true });
    NodeFS.mkdirSync(NodePath.join(root, ".staging", `${t + 10 * 3600_000}-running`), {
      recursive: true,
    });

    const loose = trim(root, 100 * mb, t + 10 * 3600_000);
    expect(loose.removed.toSorted()).toEqual(
      [`.staging/${t}-killed`, NodePath.relative(root, replaced.target)].toSorted(),
    );
    expect(NodeFS.existsSync(NodePath.join(root, ".staging", `${t + 10 * 3600_000}-running`))).toBe(
      true,
    );

    const tight = trim(root, 7 * mb, t + 10 * 3600_000);
    expect(tight.removed).toEqual(["new/pr-7", "new/pr-8"]);
    const tighter = trim(root, 4 * mb, t + 10 * 3600_000);
    expect(tighter.removed).toEqual(["old/main"]);
    const impossible = trim(root, 1 * mb, t + 10 * 3600_000);
    expect(impossible.removed).toEqual([]);
    expect(readNewest(root, { ...main, fingerprint: "new" }, temp(), unlockedLocker).ok).toBe(true);
    expect(NodeFS.readdirSync(NodePath.join(root, ".trash"))).toEqual([]);
  });

  it.skipIf(!linux)("never deletes while a run is copying out", () => {
    const root = temp();
    publishDb(root, { a: "1" }, { now: 1_700_000_000_000 });
    publishDb(root, { a: "2" }, { now: 1_700_000_000_001 });
    const lock = NodePath.join(root, ".lock");
    NodeFS.writeFileSync(lock, "");
    const holder = NodeChildProcess.spawn("flock", ["-s", lock, "sleep", "5"]);
    try {
      NodeChildProcess.spawnSync("sleep", ["0.5"]);
      const busy = flockLocker(root, 1).exclusive(["true"]);
      expect(busy).toBe("busy");
      expect(NodeFS.readdirSync(NodePath.join(root, "f1/main/1-of-2"))).toHaveLength(2);
      expect(readNewest(root, main, temp(), flockLocker(root, 1)).ok).toBe(true);
    } finally {
      holder.kill();
    }
  });
});

describe("the cached test run fwai CI wraps", () => {
  const scripts = [
    "test-cached.ts",
    "lib/cached-tests.ts",
    "lib/cli-test-files.ts",
    "lib/sharded-tests.ts",
    "lib/fwai-cached-test-results.ts",
    "lib/fwai-portable-test-tasks.ts",
    "lib/fwai-ci-test-cache.ts",
    "fwai-ci-test-cache.ts",
  ];

  function fixture() {
    const directory = temp();
    const outside = temp();
    NodeFS.mkdirSync(NodePath.join(directory, "scripts/lib"), { recursive: true });
    NodeFS.mkdirSync(NodePath.join(directory, "node_modules/.bin"), { recursive: true });
    for (const file of scripts) {
      NodeFS.copyFileSync(
        NodePath.join(repo, "scripts", file),
        NodePath.join(directory, "scripts", file),
      );
    }
    NodeFS.symlinkSync(
      NodePath.join(repo, "node_modules/vite-plus"),
      NodePath.join(directory, "node_modules/vite-plus"),
      "dir",
    );
    NodeFS.symlinkSync(
      NodePath.join(repo, "node_modules/.bin/vp"),
      NodePath.join(directory, "node_modules/.bin/vp"),
    );
    NodeFS.writeFileSync(
      NodePath.join(directory, "package.json"),
      '{"type":"module","scripts":{"test:cached":"node scripts/test-cached.ts"}}',
    );
    NodeFS.writeFileSync(NodePath.join(directory, ".gitignore"), "node_modules\n");
    NodeFS.writeFileSync(
      NodePath.join(directory, "vite.config.ts"),
      'import {cachedTestInclude, cachedTestTasks} from "./scripts/lib/cached-tests.ts"; import {fwaiPortableTestTasks} from "./scripts/lib/fwai-portable-test-tasks.ts"; export default {run:{tasks:fwaiPortableTestTasks(cachedTestTasks(process.env.T3_CACHED_TESTS), process.env, import.meta.dirname)},test:{include:(await cachedTestInclude()) ?? ["**/*.test.ts"]}};',
    );
    const header = 'import {test,expect} from "vite-plus/test"; import * as fs from "node:fs";';
    const write = (name: string, body: string) =>
      NodeFS.writeFileSync(NodePath.join(directory, name), `${header}\n${body}`);
    // Ends last: Vite Task does not record a task that passes after another one failed.
    write(
      "input.test.ts",
      'test("reads its input", async () => { await new Promise((r) => setTimeout(r, 3000)); expect(fs.readFileSync(new URL("input.txt", import.meta.url), "utf8")).toBe("good"); });',
    );
    // Reads a file outside the workspace, which the cache cannot see.
    write(
      "outside.test.ts",
      `test("outside", () => expect(fs.existsSync(${JSON.stringify(NodePath.join(outside, "broken"))})).toBe(false));`,
    );
    NodeFS.writeFileSync(NodePath.join(directory, "input.txt"), "bad");
    NodeChildProcess.execFileSync("git", ["init", "-q"], { cwd: directory });
    const stats = NodePath.join(directory, "stats.json");
    // Outside the workspace, as in CI: Vite Task leaves its own cache out of the directory listings
    // it records, so a cache inside the workspace would show up there once it moves away.
    const firstCache = NodePath.join(temp(), "job-1", "test-cache");
    let cache = firstCache;
    const useCache = (path: string) => (cache = path);
    const run = (...args: Array<string>) => {
      NodeFS.rmSync(stats, { force: true });
      const { T3_CACHED_TESTS: _, ...env } = process.env;
      const result = NodeChildProcess.spawnSync(
        process.execPath,
        [NodePath.join(directory, "scripts/test-cached.ts"), "--concurrency", "2", ...args],
        {
          cwd: directory,
          encoding: "utf8",
          env: {
            ...env,
            NODE_OPTIONS: "",
            VP_REMOTE_CACHE: "off",
            VITE_CACHE_PATH: cache,
            T3CODE_FWAI_PORTABLE_TESTS: "1",
            T3CODE_FWAI_TEST_CACHE_STATS: stats,
            PATH: `${NodePath.join(directory, "node_modules/.bin")}${NodePath.delimiter}${process.env.PATH}`,
          },
        },
      );
      return {
        status: result.status,
        stdout: result.stdout + result.stderr,
        stats: JSON.parse(NodeFS.readFileSync(stats, "utf8")) as CacheStats & {
          hits: Array<string>;
          ran: Array<string>;
        },
      };
    };
    // The Test step: the cache script's `test` around `vp run test:cached`.
    const step = (cache: string) => {
      const scratch = temp();
      const githubEnv = NodePath.join(scratch, "github-env");
      NodeFS.writeFileSync(githubEnv, "");
      const result = NodeChildProcess.spawnSync(
        process.execPath,
        [
          NodePath.join(directory, "scripts/fwai-ci-test-cache.ts"),
          "test",
          "--log",
          NodePath.join(scratch, "test.log"),
          "--",
          "--concurrency",
          "2",
        ],
        {
          cwd: directory,
          encoding: "utf8",
          env: {
            ...process.env,
            NODE_OPTIONS: "",
            VP_REMOTE_CACHE: "off",
            VITE_CACHE_PATH: cache,
            FWAI_CI_SCRATCH: scratch,
            GITHUB_ENV: githubEnv,
            T3CODE_FWAI_PORTABLE_TESTS: "1",
            T3CODE_FWAI_TEST_CACHE_STATS: stats,
            PATH: `${NodePath.join(directory, "node_modules/.bin")}${NodePath.delimiter}${process.env.PATH}`,
          },
        },
      );
      return {
        status: result.status,
        stdout: result.stdout + result.stderr,
        githubEnv: NodeFS.readFileSync(githubEnv, "utf8"),
        stats: JSON.parse(NodeFS.readFileSync(stats, "utf8")) as CacheStats,
      };
    };
    return { directory, outside, run, step, useCache, firstCache };
  }

  it("never caches a failure, counts hits and runs, and names a cached result that does not hold", () => {
    const { directory, outside, run, useCache, firstCache } = fixture();
    const failed = run();
    expect(failed.status).not.toBe(0);
    expect(failed.stdout).toContain("node '");
    expect(failed.stats).toMatchObject({ files: 2, hits: [] });
    expect(failed.stats.ran.toSorted()).toEqual(["input.test.ts", "outside.test.ts"]);

    NodeFS.writeFileSync(NodePath.join(directory, "input.txt"), "good");
    const fixed = run();
    expect(fixed.status).toBe(0);
    expect(fixed.stats).toMatchObject({ hits: ["outside.test.ts"], ran: ["input.test.ts"] });

    // Each job works on its own copy at its own path: entries recorded at one hit at another.
    const copy = NodePath.join(temp(), "another-job", "test-cache");
    NodeFS.cpSync(firstCache, copy, { recursive: true });
    useCache(copy);
    const elsewhere = run();
    expect(elsewhere.status).toBe(0);
    expect(elsewhere.stats.hits.toSorted()).toEqual(["input.test.ts", "outside.test.ts"]);

    NodeFS.writeFileSync(NodePath.join(outside, "broken"), "");
    const checked = run("--verify-hits", "3");
    expect(checked.status).not.toBe(0);
    expect(checked.stats.hits.toSorted()).toEqual(["input.test.ts", "outside.test.ts"]);
    expect(checked.stats.status).toBe(0);
    const verified = verifiedFiles(checked.stats, 3, process.env);
    expect(verified.toSorted()).toEqual(["input.test.ts", "outside.test.ts"]);
    expect(checked.stdout).toContain("Verifying cached result without cache: test-cache:");
    expect(failedVerifications(checked.stdout, verified)).toEqual(["outside.test.ts"]);
    expect(failedVerifications(checked.stdout, ["input.test.ts"])).toEqual([]);
  });

  it("runs every test again without a cache whose entries Vite Task cannot read", () => {
    const { directory, step } = fixture();
    NodeFS.writeFileSync(NodePath.join(directory, "input.txt"), "good");
    const cache = NodePath.join(temp(), "test-cache");
    expect(step(cache).status).toBe(0);
    const db = new NodeSqlite.DatabaseSync(NodePath.join(cache, VP_CACHE_DIR, "cache.db"));
    db.exec("UPDATE cache_entries SET value = randomblob(length(value))");
    db.close();
    const garbled = step(cache);
    expect(garbled.status, garbled.stdout).toBe(0);
    expect(garbled.stdout).toContain("Cache lookup failed");
    expect(garbled.stdout).toContain(
      "::warning::Vite Task could not read the test cache; every test runs again without it.",
    );
    expect(garbled.stats).toMatchObject({ hits: [] });
    expect(garbled.stats.ran?.toSorted()).toEqual(["input.test.ts", "outside.test.ts"]);
    expect(garbled.githubEnv).toMatch(/^VITE_CACHE_PATH=.*\/test-cache\/retry$/m);
  });
});

describe("the Test Server job's cache steps", () => {
  // The steps' scripts exactly as .github/workflows/fwai-ci.yml has them.
  const step = (name: string) => {
    const workflow = NodeFS.readFileSync(
      NodePath.join(repo, ".github/workflows/fwai-ci.yml"),
      "utf8",
    );
    const start = workflow.indexOf(`- name: ${name}\n`);
    expect(start).toBeGreaterThan(0);
    const lines = workflow.slice(start).split("\n");
    const run = lines.findIndex((line) => line.trim() === "run: |");
    const body: Array<string> = [];
    for (const line of lines.slice(run + 1)) {
      if (line.trim() !== "" && !line.startsWith(" ".repeat(10))) break;
      body.push(line.slice(10));
    }
    return body.join("\n").replaceAll("${{ steps.test.outcome }}", "$OUTCOME");
  };

  function job(event: Record<string, string>) {
    const dir = temp();
    const scratch = NodePath.join(dir, "scratch");
    NodeFS.mkdirSync(scratch);
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: dir,
      SHARD: "1/2",
      TEST_SETTINGS: "--concurrency 8",
      FWAI_CI_CACHE: NodePath.join(dir, "fwai-ci"),
      FWAI_CI_SCRATCH: scratch,
      GITHUB_ENV: NodePath.join(dir, "github-env"),
      GITHUB_STEP_SUMMARY: NodePath.join(dir, "summary.md"),
      GITHUB_REPOSITORY: "dobig/fwai_code",
      GITHUB_RUN_ID: "1",
      GITHUB_RUN_ATTEMPT: "1",
      GITHUB_SHA: "0123456789",
      ...event,
    };
    NodeFS.writeFileSync(env.GITHUB_ENV!, "");
    const bash = (script: string, extra: NodeJS.ProcessEnv = {}) =>
      NodeChildProcess.spawnSync("bash", ["-e", "-c", script], {
        cwd: repo,
        env: { ...env, ...extra },
        encoding: "utf8",
      });
    const jobEnv = () =>
      Object.fromEntries(
        NodeFS.readFileSync(env.GITHUB_ENV!, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
      ) as Record<string, string>;
    return { dir, env, bash, jobEnv };
  }

  it("prepares, checks and publishes a main run as the workflow calls them", () => {
    const main = job({ GITHUB_EVENT_NAME: "push", GITHUB_REF: "refs/heads/main" });
    const prepared = main.bash(step("Prepare the test cache"));
    expect(prepared.status, prepared.stdout + prepared.stderr).toBe(0);
    expect(prepared.stdout).not.toContain("could not be prepared");
    const { VITE_CACHE_PATH: cache, T3CODE_FWAI_TEST_CACHE_STATS: stats } = main.jobEnv();
    expect(cache).toBe(NodePath.join(main.env.FWAI_CI_SCRATCH!, "test-cache/work"));
    expect(NodeFS.readdirSync(NodePath.join(cache!, VP_CACHE_DIR))).toEqual([]);

    makeDb(NodePath.join(cache!, VP_CACHE_DIR, "cache.db"), { a: "main" });
    const finish = (hits: Array<string>) => {
      NodeFS.writeFileSync(
        stats!,
        JSON.stringify({
          files: 2,
          summary: true,
          hits,
          ran: ["a", "b"].filter((f) => !hits.includes(f)),
          status: 0,
        }),
      );
      NodeFS.writeFileSync(NodePath.join(main.env.FWAI_CI_SCRATCH!, "test-server.log"), "");
      return main.bash(step("Finish the test cache"), { ...main.jobEnv(), OUTCOME: "success" });
    };
    const reused = finish(["a"]);
    expect(reused.status).not.toBe(0);
    expect(reused.stdout).toContain("::error::main reused 1 cached results: a");
    const { fingerprint } = JSON.parse(
      NodeFS.readFileSync(
        NodePath.join(main.env.FWAI_CI_SCRATCH!, "test-cache/state.json"),
        "utf8",
      ),
    ) as { fingerprint: string };
    expect(
      readNewest(
        NodePath.join(main.dir, "fwai-ci/test-cache"),
        { fingerprint, kind: "main", shard: "1/2" },
        temp(),
        unlockedLocker,
      ).ok,
    ).toBe(false);

    const passed = finish([]);
    expect(passed.status, passed.stdout + passed.stderr).toBe(0);
    expect(passed.stdout).toMatch(/Published [0-9a-f]{16}\/main\/1-of-2\//);
  });

  it("falls back to an empty cache when preparing fails", () => {
    const broken = job({
      GITHUB_EVENT_NAME: "push",
      GITHUB_REF: "refs/heads/main",
      SHARD: "",
    });
    const prepared = broken.bash(step("Prepare the test cache"));
    expect(prepared.status).toBe(0);
    expect(prepared.stdout).toContain(
      "::warning::The test cache could not be prepared; every test runs.",
    );
    expect(broken.jobEnv().VITE_CACHE_PATH).toBe(
      NodePath.join(broken.env.FWAI_CI_SCRATCH!, "test-cache-fallback"),
    );
  });
});
