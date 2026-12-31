// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, t3code/no-global-process-runtime -- part of scripts/fwai-ci-test-cache.ts, a standalone CI script with no Effect runtime
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeZlib from "node:zlib";

// fwai CI's shared server test cache (docs/fwai/release.md, "Server test cache"). A push to main
// starts from an empty Vite Task cache and publishes it as the new snapshot; a pull request from
// this repository starts from the newest snapshot and its own last results, and publishes only its
// own. Everything else neither reads nor writes.

/** Bump to start every runner from an empty cache. */
export const CACHE_FORMAT = 1;
/** The directory Vite Task 1.9 keeps its database in, inside VITE_CACHE_PATH. */
export const VP_CACHE_DIR = "v24";

export type CacheMode =
  | { mode: "main"; reason: string }
  | { mode: "pr"; pr: number; reason: string }
  | { mode: "none"; reason: string };

export interface CacheContext {
  event: string | undefined;
  ref: string | undefined;
  repository: string | undefined;
  headRepository: string | undefined;
  baseRef: string | undefined;
  pr: string | undefined;
  switch: string | undefined;
}

/** Who reads and writes: main writes a fresh snapshot, a same-repository PR reads it and its own. */
export function testCacheMode(context: CacheContext): CacheMode {
  const none = (reason: string): CacheMode => ({ mode: "none", reason });
  if (context.event === "push") {
    if (context.ref === "refs/heads/main" && context.repository) {
      return { mode: "main", reason: "push to main: starts empty and publishes a new snapshot" };
    }
    return none(`push to ${context.ref || "an unknown ref"}, not main`);
  }
  if (context.event !== "pull_request") return none(`event ${context.event || "unknown"}`);
  const setting = (context.switch ?? "").trim().toLowerCase();
  if (setting !== "" && setting !== "on") {
    return none(`FWAI_CI_TEST_CACHE is ${JSON.stringify(context.switch)}`);
  }
  if (!context.repository || !context.headRepository) {
    return none("the pull request's repository is unknown");
  }
  if (context.headRepository !== context.repository) {
    return none(`pull request from ${context.headRepository}`);
  }
  if (context.baseRef !== "main") return none(`pull request to ${context.baseRef || "unknown"}`);
  if (!/^[1-9]\d{0,8}$/.test(context.pr ?? "")) return none("no pull request number");
  return {
    mode: "pr",
    pr: Number(context.pr),
    reason: "pull request from this repository: reads main's snapshot and its own results",
  };
}

/** What scripts/lib/fwai-cached-test-results.ts records about a run. */
export interface CacheStats {
  files?: number;
  summary?: boolean;
  hits?: Array<string>;
  ran?: Array<string>;
  /** Its exit status before `--verify-hits`, which runs only when this is 0. */
  status?: number | null;
}

const taskName = (file: string) =>
  `test-cache:${NodeCrypto.createHash("sha256").update(file).digest("hex")}`;

/**
 * The hits `--verify-hits <count>` ran again: scripts/test-cached.ts picks them by this rank, after
 * every file passed, one file per task.
 */
export function verifiedFiles(stats: CacheStats, count: number, env: NodeJS.ProcessEnv) {
  if (stats.status !== 0) return [];
  const rank = (task: string) =>
    NodeCrypto.createHash("sha256")
      .update(`${env.GITHUB_RUN_ID || "local"}:${env.GITHUB_RUN_ATTEMPT || "1"}:${task}`)
      .digest("hex");
  return (stats.hits ?? [])
    .map((file) => ({ file, rank: rank(taskName(file)) }))
    .toSorted((a, b) => a.rank.localeCompare(b.rank))
    .slice(0, count)
    .map((entry) => entry.file);
}

/**
 * Of the verified files, those whose run again failed, from the test step's log: each check prints
 * its task, then `vp run` ends it with "<passed>/<all> successful".
 */
export function failedVerifications(log: string, verified: ReadonlyArray<string>) {
  const marker = "Verifying cached result without cache: ";
  const segments = log.split(marker).slice(1);
  return verified.filter((file) => {
    const segment = segments.find((part) => part.startsWith(`${taskName(file)}\n`));
    if (!segment) return false;
    const result = /vp run: .*?(\d+)\/(\d+) successful/.exec(segment);
    return !result || result[1] !== result[2];
  });
}

/** Main must reuse nothing and, when its tests passed, have run every file. */
export function mainRunProblems(stats: CacheStats, outcome: string) {
  if (!stats.summary) return ["main's run left no task summary, so its hits cannot be counted"];
  if (stats.hits?.length) {
    return [
      `main reused ${stats.hits.length} cached results: ${stats.hits.slice(0, 5).join(", ")}`,
    ];
  }
  if (outcome === "success" && stats.ran?.length !== stats.files) {
    return [`main ran ${stats.ran?.length ?? 0} of ${stats.files ?? "?"} test files`];
  }
  return [];
}

// Files whose change changes how the tests run but that a test does not read itself, so Vite Task
// would not notice: the job, its tools and the way the cache tasks are built.
export const FINGERPRINT_FILES = [
  ".github/actions/fwai-ci-setup/action.yml",
  ".github/workflows/fwai-ci.yml",
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "scripts/fwai-ci-test-cache.ts",
  "scripts/fwai-deploy-tools.sh",
  "scripts/lib/cached-tests.ts",
  "scripts/lib/fwai-cached-test-results.ts",
  "scripts/lib/fwai-ci-test-cache.ts",
  "scripts/lib/fwai-portable-test-tasks.ts",
  "scripts/lib/sharded-tests.ts",
  "scripts/test-cached.ts",
  "vite.config.ts",
];

// Variables Vite Task passes to the tests without tracking them whose value can change a result and
// is the same on every runner. HOME, TMPDIR, RUNNER_* and the like differ per job and stay out.
export const FINGERPRINT_ENV = [
  "CI",
  "DISPLAY",
  "ELECTRON_RUN_AS_NODE",
  "GITHUB_ACTIONS",
  "LANG",
  "LD_LIBRARY_PATH",
  "LD_PRELOAD",
  "NODE_OPTIONS",
  "PLAYWRIGHT_BROWSERS_PATH",
  "TZ",
];

export interface FingerprintInputs {
  root: string;
  env: NodeJS.ProcessEnv;
  /** The test command's own settings, such as its concurrency. */
  settings: string;
  /** Prints a tool's version; undefined when it cannot run. */
  version?: (command: string, args: Array<string>) => string | undefined;
}

export function testCacheFingerprint(inputs: FingerprintInputs) {
  const { root, env } = inputs;
  const version = inputs.version ?? commandVersion;
  const sha = (data: string | Buffer) => NodeCrypto.createHash("sha256").update(data).digest("hex");
  const readOr = (file: string) => {
    try {
      return sha(NodeFS.readFileSync(NodePath.join(root, file)));
    } catch {
      return "missing";
    }
  };
  const vitePlus = (() => {
    try {
      return (
        JSON.parse(
          NodeFS.readFileSync(NodePath.join(root, "node_modules/vite-plus/package.json"), "utf8"),
        ) as { version?: string }
      ).version;
    } catch {
      return undefined;
    }
  })();
  // The Chromium build apps/server's Playwright downloads (its browsers.json).
  const chromium = (() => {
    try {
      const { browsers } = JSON.parse(
        NodeFS.readFileSync(
          NodePath.join(root, "apps/server/node_modules/playwright-core/browsers.json"),
          "utf8",
        ),
      ) as { browsers: Array<{ name: string; revision?: string; browserVersion?: string }> };
      const shell = browsers.find((browser) => browser.name === "chromium-headless-shell");
      return shell ? `${shell.revision}/${shell.browserVersion}` : "none";
    } catch {
      return "unknown";
    }
  })();
  const lines = [
    `format=${CACHE_FORMAT}`,
    `vp-cache=${VP_CACHE_DIR}`,
    `platform=${process.platform}-${process.arch}`,
    `node=${version("node", ["--version"]) ?? "unknown"}`,
    `vp=${version("vp", ["--version"])?.split("\n")[0] ?? "unknown"}`,
    `vite-plus=${vitePlus ?? "unknown"}`,
    `git=${version("git", ["--version"]) ?? "unknown"}`,
    `chromium=${chromium}`,
    `settings=${inputs.settings}`,
    ...FINGERPRINT_ENV.map((name) => `env.${name}=${JSON.stringify(env[name] ?? null)}`),
    ...FINGERPRINT_FILES.map((file) => `file.${file}=${readOr(file)}`),
  ];
  const text = `${lines.join("\n")}\n`;
  return { id: sha(text).slice(0, 16), text };
}

function commandVersion(command: string, args: Array<string>) {
  const result = NodeChildProcess.spawnSync(command, args, { encoding: "utf8", timeout: 30_000 });
  return result.status === 0 ? result.stdout.trim() : undefined;
}

// Under the shared root: <fingerprint>/{main,pr-<n>}/<shard>/<stamp>/ holds a read-only
// manifest.json and cache.db.zst; .staging/ is being written, .trash/ being deleted;
// .lock is held shared while copying out and exclusive while deleting.

export interface Manifest {
  format: number;
  /** Vite Task's database version, the directory it keeps it in. */
  vpCacheDir: string;
  fingerprint: string;
  kind: string;
  shard: string;
  sha256: string;
  bytes: number;
  run: string;
  commit: string;
  created: string;
}

export const shardKey = (shard: string) => {
  const match = /^(\d+)\/(\d+)$/.exec(shard);
  if (!match) throw new Error(`Invalid shard ${shard}`);
  return `${match[1]}-of-${match[2]}`;
};

export const kindKey = (mode: CacheMode) =>
  mode.mode === "pr" ? `pr-${mode.pr}` : mode.mode === "main" ? "main" : undefined;

const stampPattern = /^\d{13}-[\w.-]+$/;

export type ReadResult =
  | { ok: true; db: string; source: string; manifest: Manifest }
  | { ok: false; reason: string; source?: string };

const fileSha = (file: string) =>
  NodeCrypto.createHash("sha256").update(NodeFS.readFileSync(file)).digest("hex");

// A published database is zstd-compressed: about a ninth of its size (340 MB to 38 MB per shard).
const PUBLISHED_DB = "cache.db.zst";

// Under the shared lock, so trimming (exclusive) cannot delete what this picks before it is copied.
const COPY_NEWEST = `cd "$1" 2>/dev/null || exit 3
newest="$(ls -1 | grep -E '^[0-9]{13}-[A-Za-z0-9_.-]+$' | sort | tail -n 1)"
[ -n "$newest" ] || exit 3
printf '%s\\n' "$newest" >"$2/source"
exec cp -- "$newest/manifest.json" "$newest/${PUBLISHED_DB}" "$2/"`;

/**
 * Copies the newest published directory of a group to `target` and checks the copy: its manifest,
 * checksum and database. Anything unexpected deletes the copy and says why; the run then starts
 * without it.
 */
export function readNewest(
  root: string,
  expected: { fingerprint: string; kind: string; shard: string },
  target: string,
  lock: Locker,
): ReadResult {
  const group = NodePath.join(root, expected.fingerprint, expected.kind, shardKey(expected.shard));
  let source: string | undefined;
  const fail = (reason: string): ReadResult => {
    NodeFS.rmSync(target, { recursive: true, force: true });
    return { ok: false, reason, ...(source ? { source } : {}) };
  };
  NodeFS.rmSync(target, { recursive: true, force: true });
  NodeFS.mkdirSync(NodePath.join(target, VP_CACHE_DIR), { recursive: true });
  const db = NodePath.join(target, VP_CACHE_DIR, "cache.db");
  const copied = lock.shared(["sh", "-c", COPY_NEWEST, "sh", group, target]);
  try {
    source = NodePath.join(
      group,
      NodeFS.readFileSync(NodePath.join(target, "source"), "utf8").trim(),
    );
  } catch {
    // Nothing was picked.
  }
  if (copied === "busy") return fail("the cache stayed locked");
  if (copied === 3) return fail("none published");
  if (copied !== 0) return fail("could not copy it");
  let manifest: Manifest;
  try {
    manifest = JSON.parse(NodeFS.readFileSync(`${target}/manifest.json`, "utf8")) as Manifest;
  } catch {
    return fail("unreadable manifest");
  }
  if (manifest.format !== CACHE_FORMAT) {
    return fail(`format ${manifest.format}, not ${CACHE_FORMAT}`);
  }
  if (manifest.vpCacheDir !== VP_CACHE_DIR) {
    return fail(`Vite Task database ${manifest.vpCacheDir}, not ${VP_CACHE_DIR}`);
  }
  if (
    manifest.fingerprint !== expected.fingerprint ||
    manifest.kind !== expected.kind ||
    manifest.shard !== expected.shard
  ) {
    return fail("the manifest belongs to another cache");
  }
  const compressed = NodePath.join(target, PUBLISHED_DB);
  if (
    NodeFS.statSync(compressed).size !== manifest.bytes ||
    fileSha(compressed) !== manifest.sha256
  ) {
    return fail("checksum mismatch");
  }
  try {
    NodeFS.writeFileSync(db, NodeZlib.zstdDecompressSync(NodeFS.readFileSync(compressed)));
  } catch {
    return fail("cannot decompress it");
  }
  NodeFS.rmSync(compressed);
  const problem = databaseProblem(db);
  if (problem) return fail(problem);
  return { ok: true, db, source: source!, manifest };
}

const TABLES = ["cache_entries", "task_fingerprints"];

/** Undefined when the file is a database with Vite Task's two tables and nothing else. */
export function databaseProblem(file: string) {
  try {
    const db = new NodeSqlite.DatabaseSync(file, { readOnly: true });
    try {
      const check = db.prepare("PRAGMA quick_check").all() as Array<Record<string, unknown>>;
      if (check.length !== 1 || Object.values(check[0]!)[0] !== "ok") return "corrupt database";
      const tables = (
        db
          .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' ORDER BY name")
          .all() as Array<{ name: string; sql: string }>
      ).map((table) => `${table.name}:${table.sql.replace(/\s+/g, " ")}`);
      const expected = TABLES.map(
        (name) => `${name}:CREATE TABLE ${name} (key BLOB PRIMARY KEY, value BLOB)`,
      );
      if (tables.join("\n") !== expected.join("\n")) return "unexpected database layout";
      return undefined;
    } finally {
      db.close();
    }
  } catch (error) {
    return `unreadable database (${error instanceof Error ? error.message : String(error)})`;
  }
}

/**
 * Builds the run's working database from main's snapshot and the PR's own last results. Main's
 * entry stays unless it read a path this PR changes, or main has none: then the PR's own entry is
 * used. Vite Task still checks every input before it reuses an entry, so this choice only decides
 * which of two recorded results gets that check.
 */
export function mergeOwnResults(work: string, own: string, changedPaths: ReadonlyArray<string>) {
  const needles = changedPaths.filter(Boolean).map((path) => Buffer.from(path));
  const db = new NodeSqlite.DatabaseSync(work);
  let taken = 0;
  try {
    db.prepare("ATTACH DATABASE ? AS own").run(own);
    const ownTasks = db.prepare("SELECT key, value FROM own.task_fingerprints").all() as Array<{
      key: Uint8Array;
      value: Uint8Array;
    }>;
    const mainTask = db.prepare("SELECT value FROM main.task_fingerprints WHERE key = ?");
    const mainEntry = db.prepare("SELECT value FROM main.cache_entries WHERE key = ?");
    const ownEntry = db.prepare("SELECT value FROM own.cache_entries WHERE key = ?");
    const putTask = db.prepare("INSERT OR REPLACE INTO main.task_fingerprints VALUES (?, ?)");
    const putEntry = db.prepare("INSERT OR REPLACE INTO main.cache_entries VALUES (?, ?)");
    db.exec("BEGIN");
    for (const task of ownTasks) {
      const entry = ownEntry.get(task.value) as { value: Uint8Array } | undefined;
      if (!entry) continue;
      const current = mainTask.get(task.key) as { value: Uint8Array } | undefined;
      const recorded = current
        ? (mainEntry.get(current.value) as { value: Uint8Array } | undefined)
        : undefined;
      if (recorded) {
        const inputs = Buffer.from(recorded.value);
        if (!needles.some((needle) => inputs.includes(needle))) continue;
      }
      putTask.run(task.key, task.value);
      putEntry.run(task.value, entry.value);
      taken += 1;
    }
    db.exec("COMMIT");
  } finally {
    db.close();
  }
  return { taken };
}

export interface Locker {
  /** Runs a command holding the lock: its exit status, or "busy" when the lock never came. */
  shared(command: Array<string>): number | "busy";
  exclusive(command: Array<string>): number | "busy";
}

/**
 * Publishes the run's database: a consistent copy goes to a staging directory, then one rename puts
 * it in place, read-only. A run that stops before the rename leaves only staging, which trimming
 * deletes.
 */
export function publish(options: {
  root: string;
  db: string;
  fingerprint: string;
  kind: string;
  shard: string;
  run: string;
  commit: string;
  now?: number;
}) {
  const now = options.now ?? Date.now();
  const id = `${now}-${options.run.replace(/[^\w.-]/g, "_")}`;
  const staging = NodePath.join(options.root, ".staging", `${id}-${process.pid}`);
  NodeFS.mkdirSync(staging, { recursive: true });
  try {
    // A consistent copy beside the run's database (in the job's memory), checked, then compressed.
    const copy = `${options.db}.publish`;
    NodeFS.rmSync(copy, { force: true });
    const source = new NodeSqlite.DatabaseSync(options.db);
    try {
      source.prepare("VACUUM INTO ?").run(copy);
    } finally {
      source.close();
    }
    const problem = databaseProblem(copy);
    if (problem) {
      NodeFS.rmSync(copy, { force: true });
      throw new Error(`the run's cache is not publishable: ${problem}`);
    }
    const compressed = NodePath.join(staging, PUBLISHED_DB);
    NodeFS.writeFileSync(
      compressed,
      NodeZlib.zstdCompressSync(NodeFS.readFileSync(copy), {
        params: { [NodeZlib.constants.ZSTD_c_compressionLevel]: 3 },
      }),
    );
    NodeFS.rmSync(copy, { force: true });
    const manifest: Manifest = {
      format: CACHE_FORMAT,
      vpCacheDir: VP_CACHE_DIR,
      fingerprint: options.fingerprint,
      kind: options.kind,
      shard: options.shard,
      sha256: fileSha(compressed),
      bytes: NodeFS.statSync(compressed).size,
      run: options.run,
      commit: options.commit,
      created: new Date(now).toISOString(),
    };
    NodeFS.writeFileSync(
      NodePath.join(staging, "manifest.json"),
      `${JSON.stringify(manifest, null, 2)}\n`,
    );
    for (const file of [compressed, NodePath.join(staging, "manifest.json")]) {
      NodeFS.chmodSync(file, 0o444);
    }
    const group = NodePath.join(
      options.root,
      options.fingerprint,
      options.kind,
      shardKey(options.shard),
    );
    NodeFS.mkdirSync(group, { recursive: true });
    const target = NodePath.join(group, id);
    NodeFS.renameSync(staging, target);
    // Moving a directory to another parent needs write access to it, so it turns read-only last.
    NodeFS.chmodSync(target, 0o555);
    return { target, manifest };
  } catch (error) {
    removeTree(staging);
    throw error;
  }
}

/** Deletes a published (read-only) tree: renamed out of sight first, so nobody finds half of it. */
export function removeTree(path: string, trash?: string) {
  let victim = path;
  if (trash) {
    NodeFS.mkdirSync(trash, { recursive: true });
    victim = NodePath.join(trash, `${Date.now()}-${process.pid}-${NodePath.basename(path)}`);
    try {
      NodeFS.chmodSync(path, 0o755);
      NodeFS.renameSync(path, victim);
    } catch {
      return;
    }
  }
  const writable = (dir: string) => {
    try {
      NodeFS.chmodSync(dir, 0o755);
      for (const entry of NodeFS.readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory()) writable(NodePath.join(dir, entry.name));
      }
    } catch {
      // Already gone, or not ours to change: rmSync reports what is left.
    }
  };
  writable(victim);
  NodeFS.rmSync(victim, { recursive: true, force: true });
}

function treeBytes(path: string): number {
  let total = 0;
  let entries: Array<NodeFS.Dirent>;
  try {
    entries = NodeFS.readdirSync(path, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    const child = NodePath.join(path, entry.name);
    if (entry.isDirectory()) total += treeBytes(child);
    else {
      try {
        total += NodeFS.lstatSync(child).size;
      } catch {
        // Deleted meanwhile.
      }
    }
  }
  return total;
}

const childDirs = (path: string) => {
  try {
    return NodeFS.readdirSync(path, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
      .map((entry) => entry.name);
  } catch {
    return [];
  }
};

// A published copy's time is in its name; a group's is its newest copy's.
const newestTime = (path: string): number => {
  const stamp = /^(\d{13})-/.exec(NodePath.basename(path));
  if (stamp) return Number(stamp[1]);
  let newest = 0;
  for (const name of childDirs(path))
    newest = Math.max(newest, newestTime(NodePath.join(path, name)));
  return newest;
};

export interface TrimResult {
  before: number;
  after: number;
  removed: Array<string>;
}

/**
 * Called with the exclusive lock held, so nobody is copying out. Always removes leftovers (staging
 * older than `staleMs`, trash) and every published directory a newer one in its group replaced.
 * Over `capBytes` it then removes whole pull requests, least recently published first, and then
 * older fingerprints' main snapshots, oldest first. The newest main snapshot is never removed.
 */
export function trim(root: string, capBytes: number, now = Date.now(), staleMs = 3 * 3600_000) {
  const removed: Array<string> = [];
  const trash = NodePath.join(root, ".trash");
  const remove = (path: string) => {
    removeTree(path, trash);
    removed.push(NodePath.relative(root, path));
  };
  for (const name of childDirs(trash).concat(
    NodeFS.existsSync(trash)
      ? NodeFS.readdirSync(trash).filter((name) => name.startsWith("."))
      : [],
  )) {
    removeTree(NodePath.join(trash, name));
  }
  const staging = NodePath.join(root, ".staging");
  for (const name of NodeFS.existsSync(staging) ? NodeFS.readdirSync(staging) : []) {
    const path = NodePath.join(staging, name);
    if (now - (Number(/^(\d{13})-/.exec(name)?.[1]) || 0) > staleMs) remove(path);
  }
  const before = treeBytes(root);
  for (const fingerprint of childDirs(root)) {
    for (const kind of childDirs(NodePath.join(root, fingerprint))) {
      for (const shard of childDirs(NodePath.join(root, fingerprint, kind))) {
        const group = NodePath.join(root, fingerprint, kind, shard);
        const stamps = childDirs(group)
          .filter((name) => stampPattern.test(name))
          .sort();
        for (const name of stamps.slice(0, -1)) remove(NodePath.join(group, name));
      }
    }
  }
  let total = treeBytes(root);
  const prs: Array<{ path: string; time: number }> = [];
  const mains: Array<{ path: string; time: number }> = [];
  for (const fingerprint of childDirs(root)) {
    for (const kind of childDirs(NodePath.join(root, fingerprint))) {
      const path = NodePath.join(root, fingerprint, kind);
      (kind === "main" ? mains : prs).push({ path, time: newestTime(path) });
    }
  }
  prs.sort((a, b) => a.time - b.time);
  mains.sort((a, b) => a.time - b.time);
  for (const victim of [...prs, ...mains.slice(0, -1)]) {
    if (total <= capBytes) break;
    const bytes = treeBytes(victim.path);
    remove(victim.path);
    total -= bytes;
  }
  for (const fingerprint of childDirs(root)) {
    const path = NodePath.join(root, fingerprint);
    if (childDirs(path).length > 0) continue;
    try {
      // Not recursive: a publish, which takes no lock, may be creating a group in it right now.
      NodeFS.rmdirSync(path);
    } catch {
      // Not empty any more.
    }
  }
  return { before, after: treeBytes(root), removed } satisfies TrimResult;
}

/** `flock` on the shared root's lock file: the runners are Linux, with util-linux. */
export function flockLocker(root: string, waitSeconds = 60): Locker {
  const lock = NodePath.join(root, ".lock");
  NodeFS.mkdirSync(root, { recursive: true });
  NodeFS.closeSync(NodeFS.openSync(lock, "a"));
  const run = (mode: "-s" | "-x", command: Array<string>) => {
    const result = NodeChildProcess.spawnSync(
      "flock",
      [mode, "-w", String(waitSeconds), "-E", "75", lock, ...command],
      { stdio: ["ignore", "inherit", "inherit"] },
    );
    if (result.error) throw result.error;
    return result.status === 75 ? "busy" : (result.status ?? 1);
  };
  return { shared: (command) => run("-s", command), exclusive: (command) => run("-x", command) };
}

/** Runs commands without a lock: for tests, which run one at a time. */
export const unlockedLocker: Locker = {
  shared: (command) => runPlain(command),
  exclusive: (command) => runPlain(command),
};

function runPlain(command: Array<string>) {
  const result = NodeChildProcess.spawnSync(command[0]!, command.slice(1), { stdio: "inherit" });
  if (result.error) throw result.error;
  return result.status ?? 1;
}
