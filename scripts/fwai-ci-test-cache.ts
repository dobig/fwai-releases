// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- standalone CI script beside scripts/test-cached.ts, with no Effect runtime
// fwai CI's shared server test cache around `vp run test:cached` in the `Test Server` job
// (.github/workflows/fwai-ci.yml; docs/fwai/release.md, "Server test cache").
//
//   node scripts/fwai-ci-test-cache.ts prepare --shard 1/2 --settings="<test command options>"
//   node scripts/fwai-ci-test-cache.ts test --log <file> -- <vp run test:cached arguments>
//   node scripts/fwai-ci-test-cache.ts finish --outcome <the test step's outcome>
//   node scripts/fwai-ci-test-cache.ts trim [--locked]
//
// `prepare` picks the run's cache and points VITE_CACHE_PATH at a private copy; `test` runs the
// tests, again without the cache when Vite Task cannot read it; `finish` reports it, fails a main
// run that reused anything, publishes a passing run and trims the shared root.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import {
  type CacheStats,
  flockLocker,
  kindKey,
  failedVerifications,
  mainRunProblems,
  mergeOwnResults,
  publish,
  readNewest,
  type ReadResult,
  testCacheFingerprint,
  testCacheMode,
  trim,
  verifiedFiles,
  VP_CACHE_DIR,
} from "./lib/fwai-ci-test-cache.ts";

const repoRoot = NodePath.resolve(import.meta.dirname, "..");
const env = process.env;
const { values, positionals } = NodeUtil.parseArgs({
  allowPositionals: true,
  options: {
    shard: { type: "string" },
    settings: { type: "string", default: "" },
    outcome: { type: "string" },
    locked: { type: "boolean", default: false },
    "verify-hits": { type: "string", default: "0" },
    log: { type: "string" },
  },
});
const capBytes = Number(env.FWAI_CI_TEST_CACHE_CAP_GB || 5) * 1024 ** 3;
const sharedRoot = () => NodePath.join(required("FWAI_CI_CACHE"), "test-cache");
const local = NodePath.join(required("FWAI_CI_SCRATCH"), "test-cache");
const statePath = NodePath.join(local, "state.json");

function required(name: string) {
  const value = env[name];
  if (!value) throw new Error(`${name} is not set; run after .github/actions/fwai-ci-setup`);
  return value;
}

const mode = testCacheMode({
  event: env.GITHUB_EVENT_NAME,
  ref: env.GITHUB_REF,
  repository: env.GITHUB_REPOSITORY,
  headRepository: env.FWAI_CI_HEAD_REPOSITORY,
  baseRef: env.FWAI_CI_BASE_REF,
  pr: env.FWAI_CI_PR,
  switch: env.FWAI_CI_TEST_CACHE,
});

interface State {
  mode: typeof mode;
  fingerprint: string;
  shard: string;
  main?: Source;
  own?: Source;
  merged?: number;
}
type Source =
  | { used: true; path: string; run: string; commit: string }
  | { used: false; reason: string };

const runLink = (run: string) =>
  `${env.GITHUB_SERVER_URL ?? "https://github.com"}/${env.GITHUB_REPOSITORY}/actions/runs/${run.split("/")[0]}`;

function source(result: ReadResult): Source {
  if (!result.ok) return { used: false, reason: result.reason };
  return {
    used: true,
    path: result.source,
    run: result.manifest.run,
    commit: result.manifest.commit,
  };
}

function changedPaths() {
  const diff = NodeChildProcess.spawnSync(
    "git",
    ["diff", "--name-only", "--no-renames", "HEAD^1", "HEAD"],
    { cwd: repoRoot, encoding: "utf8" },
  );
  return diff.status === 0 ? diff.stdout.split("\n").filter(Boolean) : [];
}

function prepare() {
  const shard = values.shard;
  if (!shard) throw new Error("--shard is required");
  const fingerprint = testCacheFingerprint({ root: repoRoot, env, settings: values.settings });
  console.log(`Server test cache: ${mode.mode} (${mode.reason})`);
  console.log(`Fingerprint ${fingerprint.id}:\n${fingerprint.text}`);
  NodeFS.rmSync(local, { recursive: true, force: true });
  const work = NodePath.join(local, "work");
  NodeFS.mkdirSync(NodePath.join(work, VP_CACHE_DIR), { recursive: true });
  const state: State = { mode, fingerprint: fingerprint.id, shard };
  if (mode.mode === "pr") {
    const lock = flockLocker(sharedRoot());
    const read = (kind: string, into: string) => {
      const result = readNewest(
        sharedRoot(),
        { fingerprint: fingerprint.id, kind, shard },
        NodePath.join(local, into),
        lock,
      );
      if (!result.ok && result.source) {
        console.log(`::warning::Not using ${result.source}: ${result.reason}`);
      }
      return { result, source: source(result) };
    };
    const main = read("main", "main");
    const own = read(kindKey(mode)!, "own");
    state.main = main.source;
    state.own = own.source;
    const db = NodePath.join(work, VP_CACHE_DIR, "cache.db");
    const base = main.result.ok ? main.result : own.result.ok ? own.result : undefined;
    if (base) NodeFS.copyFileSync(base.db, db);
    if (main.result.ok && own.result.ok) {
      try {
        state.merged = mergeOwnResults(db, own.result.db, changedPaths()).taken;
      } catch (error) {
        console.log(`::warning::Could not add this PR's own results: ${String(error)}`);
        NodeFS.copyFileSync(main.result.db, db);
      }
    }
    NodeFS.rmSync(NodePath.join(local, "main"), { recursive: true, force: true });
    NodeFS.rmSync(NodePath.join(local, "own"), { recursive: true, force: true });
  }
  NodeFS.writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`);
  const lines = [
    `VITE_CACHE_PATH=${work}`,
    `T3CODE_FWAI_TEST_CACHE_STATS=${NodePath.join(local, "stats.json")}`,
  ];
  if (env.GITHUB_ENV) NodeFS.appendFileSync(env.GITHUB_ENV, `${lines.join("\n")}\n`);
  else console.log(lines.join("\n"));
  console.log(describe(state));
}

function describe(state: State) {
  const show = (name: string, entry: Source | undefined) =>
    !entry
      ? `${name}: not read`
      : entry.used
        ? `${name}: [run ${entry.run}](${runLink(entry.run)}) at ${entry.commit.slice(0, 10)}`
        : `${name}: none (${entry.reason})`;
  return state.mode.mode === "pr"
    ? `${show("main snapshot", state.main)}; ${show("this PR's own", state.own)}; ${state.merged ?? 0} entries taken from this PR's own`
    : state.mode.mode === "main"
      ? "main: started from an empty cache"
      : "no cache read or written";
}

function finish() {
  const outcome = values.outcome ?? "unknown";
  let state: State | undefined;
  try {
    state = JSON.parse(NodeFS.readFileSync(statePath, "utf8")) as State;
  } catch {
    console.log("::warning::The cache was not prepared; nothing is published.");
  }
  let stats: CacheStats = {};
  try {
    stats = JSON.parse(
      NodeFS.readFileSync(
        env.T3CODE_FWAI_TEST_CACHE_STATS || NodePath.join(local, "stats.json"),
        "utf8",
      ),
    ) as CacheStats;
  } catch {
    // The test step did not get as far as writing them.
  }
  const failures = mode.mode === "main" ? mainRunProblems(stats, outcome) : [];
  const verified = verifiedFiles(stats, Number(values["verify-hits"]), env);
  let log = "";
  try {
    log = values.log ? NodeFS.readFileSync(values.log, "utf8") : "";
  } catch {
    // No log: a failed check is then attributed to every checked file below.
  }
  let mismatched = failedVerifications(log, verified);
  if (outcome === "failure" && stats.status === 0 && verified.length && !mismatched.length) {
    mismatched = verified;
    failures.push(
      `a reused result did not hold when run again; it is one of: ${verified.join(", ")}`,
    );
  } else {
    for (const file of mismatched)
      failures.push(`a reused result did not hold when run again: ${file}`);
  }
  const shard = state?.shard ?? values.shard ?? "?";
  const summary = [
    `### Shared server test cache (${shard})`,
    "",
    `${mode.mode}: ${mode.reason}. ${state ? describe(state) : "Not prepared."}`,
    "",
    `${stats.files ?? "?"} files: ${stats.hits?.length ?? "?"} hits, ${stats.ran?.length ?? "?"} run, ${verified.length} hits checked by running them again${verified.length ? ` (${verified.join(", ")})` : ""}${mismatched.length ? `, ${mismatched.length} did not hold` : ""}.`,
  ];
  const kind = kindKey(mode);
  if (state && kind && outcome === "success" && failures.length === 0) {
    try {
      const { target } = publish({
        root: sharedRoot(),
        db: NodePath.join(
          env.VITE_CACHE_PATH || NodePath.join(local, "work"),
          VP_CACHE_DIR,
          "cache.db",
        ),
        fingerprint: state.fingerprint,
        kind,
        shard: state.shard,
        run: `${env.GITHUB_RUN_ID ?? "local"}/${env.GITHUB_RUN_ATTEMPT ?? "1"}`,
        commit: env.GITHUB_SHA ?? "unknown",
      });
      summary.push("", `Published ${NodePath.relative(sharedRoot(), target)}.`);
    } catch (error) {
      console.log(`::warning::Could not publish the cache: ${String(error)}`);
      summary.push("", "Not published: see the log.");
    }
  } else if (kind) {
    summary.push(
      "",
      `Not published: the tests ${outcome === "success" ? "passed, but see above" : `ended ${outcome}`}.`,
    );
  }
  if (kind) {
    let status: number | string;
    try {
      status = flockLocker(sharedRoot()).exclusive([
        process.execPath,
        import.meta.filename,
        "trim",
        "--locked",
      ]);
    } catch (error) {
      status = String(error);
    }
    if (status !== 0) {
      console.log(`::warning::The cache was not trimmed (${status}); a later job will.`);
    }
  }
  for (const failure of failures) console.log(`::error::${failure}`);
  const text = `${[...summary, ...failures.map((failure) => `\n**${failure}**`)].join("\n")}\n\n`;
  console.log(text);
  if (env.GITHUB_STEP_SUMMARY) NodeFS.appendFileSync(env.GITHUB_STEP_SUMMARY, text);
  if (failures.length) process.exitCode = 1;
}

function runTrim() {
  if (!values.locked) {
    const status = flockLocker(sharedRoot()).exclusive([
      process.execPath,
      import.meta.filename,
      "trim",
      "--locked",
    ]);
    process.exitCode = typeof status === "number" ? status : 75;
    return;
  }
  const result = trim(sharedRoot(), capBytes);
  const gb = (bytes: number) => (bytes / 1024 ** 3).toFixed(2);
  console.log(
    `Server test cache: ${gb(result.before)} GB -> ${gb(result.after)} GB (cap ${gb(capBytes)} GB)${result.removed.length ? `; removed ${result.removed.join(", ")}` : ""}`,
  );
  if (result.after > capBytes)
    console.log("::warning::The newest main snapshot alone is over the cap.");
}

// Vite Task stops when it cannot decode an entry, so a database that passed the checks in
// `prepare` but holds such an entry would fail every test file; those run again without it.
async function test() {
  const log = values.log;
  if (!log) throw new Error("--log is required");
  NodeFS.writeFileSync(log, "");
  const run = (cache: string) =>
    new Promise<number>((resolve, reject) => {
      const child = NodeChildProcess.spawn(
        NodePath.join(repoRoot, "node_modules/.bin/vp"),
        ["run", "test:cached", "--", ...positionals.slice(1)],
        {
          cwd: repoRoot,
          env: { ...env, VITE_CACHE_PATH: cache },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      const tee = (out: NodeJS.WriteStream) => (chunk: Buffer) => {
        out.write(chunk);
        NodeFS.appendFileSync(log, chunk);
      };
      child.stdout.on("data", tee(process.stdout));
      child.stderr.on("data", tee(process.stderr));
      child.once("error", reject);
      child.once("close", (code, signal) => resolve(code ?? (signal ? 128 : 1)));
    });
  const status = await run(required("VITE_CACHE_PATH"));
  if (status === 0 || !NodeFS.readFileSync(log, "utf8").includes("Cache lookup failed")) {
    process.exitCode = status;
    return;
  }
  console.log(
    "::warning::Vite Task could not read the test cache; every test runs again without it.",
  );
  const retry = NodePath.join(local, "retry");
  NodeFS.rmSync(retry, { recursive: true, force: true });
  NodeFS.mkdirSync(NodePath.join(retry, VP_CACHE_DIR), { recursive: true });
  if (env.T3CODE_FWAI_TEST_CACHE_STATS)
    NodeFS.rmSync(env.T3CODE_FWAI_TEST_CACHE_STATS, { force: true });
  if (env.GITHUB_ENV) NodeFS.appendFileSync(env.GITHUB_ENV, `VITE_CACHE_PATH=${retry}\n`);
  process.exitCode = await run(retry);
}

const command = positionals[0];
if (command === "prepare") prepare();
else if (command === "test") await test();
else if (command === "finish") finish();
else if (command === "trim") runTrim();
else throw new Error(`Unknown command ${command}; use prepare, finish or trim`);
