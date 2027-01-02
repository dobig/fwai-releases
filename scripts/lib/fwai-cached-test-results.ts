// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- part of scripts/test-cached.ts, a standalone script with no Effect runtime
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { readRunSummary } from "./cached-tests.ts";

export type FileResult = { kind: "passed" } | { kind: "failed"; reason: string };

// `vp run` stops at the first failed task and SIGKILLs the others still running; its summary lists
// tasks in the order they ended, so the first failure is real and a later 137 is one it killed.
const STOPPED_EXIT_CODE = 137;

/** Results of one `vp run` from its summary; `stopped` files were killed for another file's failure. */
export function classifyRun(tasks: ReadonlyArray<unknown>, files: ReadonlyArray<string>) {
  const results = new Map<string, FileResult>();
  const stopped: Array<string> = [];
  let failureSeen = false;
  for (const task of tasks) {
    if (typeof task !== "object" || task === null) continue;
    const name = "task_name" in task ? task.task_name : undefined;
    const command = "command" in task ? task.command : undefined;
    if (typeof name !== "string" || typeof command !== "string") continue;
    if (!name.startsWith("test-cache:") || name === "test-cache:run") continue;
    const cwd = "cwd" in task && typeof task.cwd === "string" ? task.cwd : "";
    const taskFiles = files.filter((file) => command.includes(` ${shellArg(cwd, file)}`));
    const outcome = outcomeOf("result" in task ? task.result : undefined);
    if (outcome.kind === "failed" && failureSeen && outcome.exitCode === STOPPED_EXIT_CODE) {
      stopped.push(...taskFiles);
      continue;
    }
    if (outcome.kind !== "passed") failureSeen = true;
    const result: FileResult =
      outcome.kind === "passed"
        ? outcome
        : {
            kind: "failed",
            reason: outcome.kind === "failed" ? describeExit(outcome.exitCode) : outcome.detail,
          };
    for (const file of taskFiles) results.set(file, result);
  }
  return { results, stopped };
}

/**
 * Runs the files `vp run` left without a result after a failure again, round by round, until every
 * file has one; a failed file never runs again. Prints and returns the overall status.
 */
export function fwaiFinishCachedTests(options: {
  root: string;
  env: NodeJS.ProcessEnv;
  concurrency: number;
  result: { status: number | null; signal: NodeJS.Signals | null };
  shard?: string | undefined;
}) {
  const { root, env } = options;
  const request = JSON.parse(env.T3_CACHED_TESTS ?? "{}") as {
    run: string;
    files: Array<string>;
  };
  const cacheRoot = env.VITE_CACHE_PATH || NodePath.join(root, "node_modules/.vite/task-cache");
  const results = new Map<string, FileResult>();
  const stopped = new Set<string>();
  let current = { run: request.run, ...options.result };
  let runs = 1;
  const hits: Array<string> = [];
  const ran = new Set<string>();
  for (;;) {
    const summary = readRunSummary(cacheRoot, current.run);
    if (!summary && current.status === 0 && runs === 1) {
      writeCacheStats(env, { files: request.files.length, summary: false, status: 0 });
      return 0;
    }
    const pending = request.files.filter((file) => !results.has(file));
    const round = classifyRun(summary?.tasks ?? [], pending);
    const hit = cachedFiles(summary?.tasks ?? [], pending);
    hits.push(...hit);
    for (const file of round.results.keys()) if (!hit.includes(file)) ran.add(file);
    for (const [file, result] of round.results) {
      results.set(file, result);
      // Named right away: a job timeout would cut off the summary printed at the end.
      if (result.kind === "failed") console.log(`fwai: failed: ${file}: ${result.reason}`);
    }
    for (const file of round.stopped) stopped.add(file);
    const remaining = request.files.filter((file) => !results.has(file));
    if (
      remaining.length === 0 ||
      current.status === 0 ||
      current.signal !== null ||
      round.results.size === 0
    ) {
      break;
    }
    console.log(
      `\nfwai: ${remaining.length} test files have no result after a failure; running them again.\n`,
    );
    const run = NodeCrypto.randomBytes(16).toString("hex");
    const next = NodeChildProcess.spawnSync(
      NodePath.join(root, "node_modules/.bin/vp"),
      ["run", "--concurrency-limit", String(options.concurrency), "test-cache"],
      {
        cwd: root,
        env: { ...env, T3_CACHED_TESTS: JSON.stringify({ ...request, run, files: remaining }) },
        stdio: "inherit",
      },
    );
    if (next.error) throw next.error;
    current = { run, status: next.status, signal: next.signal };
    runs += 1;
  }
  const failed = [...results].filter(([, result]) => result.kind === "failed");
  const missing = request.files.filter((file) => !results.has(file));
  const status = failed.length || missing.length ? current.status || 1 : current.status;
  writeCacheStats(env, { files: request.files.length, summary: true, hits, ran: [...ran], status });
  const passed = results.size - failed.length;
  if (missing.length && current.status === 0) {
    console.log(
      `\nfwai: vp run passed, but ${missing.length} ${missing.length === 1 ? "file" : "files"} could not be matched in vp's summary (a fault in this script, not a test): ${missing.slice(0, 5).join(", ")}${missing.length > 5 ? ", ..." : ""}`,
    );
  }
  const reason = (file: string) => {
    const result = results.get(file);
    return result?.kind === "failed" ? result.reason : (result?.kind ?? "no result");
  };
  const lines = [
    `Test files: ${passed} passed, ${failed.length} failed, ${missing.length} without a result (${runs} ${runs === 1 ? "run" : "runs"}).`,
    ...(failed.length ? ["Failed:", ...failed.map(([file]) => `  ${file}: ${reason(file)}`)] : []),
    ...(missing.length ? ["Without a result:", ...missing.map((file) => `  ${file}`)] : []),
    ...(stopped.size
      ? [
          "Stopped when another file failed, then run again:",
          ...[...stopped].map((file) => `  ${file}: ${reason(file)}`),
        ]
      : []),
  ];
  console.log(`\n${lines.join("\n")}`);
  if (env.GITHUB_STEP_SUMMARY) {
    NodeFS.appendFileSync(
      env.GITHUB_STEP_SUMMARY,
      `### Test files (${options.shard ?? "unsharded"})\n\n${lines
        .map((line) => (line.startsWith("  ") ? `- \`${line.trim()}\`` : `\n${line}\n`))
        .join("\n")}\n\n`,
    );
  }
  if (failed.length || missing.length) return current.status || 1;
  return current.status;
}

// fwai CI's shared test cache (scripts/fwai-ci-test-cache.ts) reads which files hit and which ran
// from the file T3CODE_FWAI_TEST_CACHE_STATS names.
function writeCacheStats(env: NodeJS.ProcessEnv, update: Record<string, unknown>) {
  const file = env.T3CODE_FWAI_TEST_CACHE_STATS;
  if (!file) return;
  let stats: Record<string, unknown> = {};
  try {
    stats = JSON.parse(NodeFS.readFileSync(file, "utf8")) as Record<string, unknown>;
  } catch {
    // First write.
  }
  NodeFS.writeFileSync(file, `${JSON.stringify({ ...stats, ...update })}\n`);
}

function cachedFiles(tasks: ReadonlyArray<unknown>, files: ReadonlyArray<string>) {
  return tasks.flatMap((task) =>
    typeof task === "object" &&
    task !== null &&
    "result" in task &&
    typeof task.result === "object" &&
    task.result !== null &&
    "CacheHit" in task.result
      ? taskFiles(task, files)
      : [],
  );
}

function taskFiles(task: object, files: ReadonlyArray<string>) {
  const command = "command" in task && typeof task.command === "string" ? task.command : "";
  const cwd = "cwd" in task && typeof task.cwd === "string" ? task.cwd : "";
  return files.filter((file) => command.includes(` ${shellArg(cwd, file)}`));
}

function shellArg(cwd: string, file: string) {
  return `'${NodePath.relative(cwd, file).replaceAll("'", "'\"'\"'")}'`;
}

function outcomeOf(
  result: unknown,
): { kind: "passed" } | { kind: "failed"; exitCode: number } | { kind: "unknown"; detail: string } {
  if (typeof result === "object" && result !== null) {
    if ("CacheHit" in result) return { kind: "passed" };
    const outcome =
      "Spawned" in result &&
      typeof result.Spawned === "object" &&
      result.Spawned !== null &&
      "outcome" in result.Spawned
        ? result.Spawned.outcome
        : undefined;
    if (typeof outcome === "object" && outcome !== null) {
      if ("Success" in outcome) return { kind: "passed" };
      if (
        "Failed" in outcome &&
        typeof outcome.Failed === "object" &&
        outcome.Failed !== null &&
        "exit_code" in outcome.Failed &&
        typeof outcome.Failed.exit_code === "number"
      ) {
        return { kind: "failed", exitCode: outcome.Failed.exit_code };
      }
    }
  }
  return { kind: "unknown", detail: `unrecognized task result ${JSON.stringify(result)}` };
}

function describeExit(code: number) {
  const signal = Object.entries(NodeOS.constants.signals).find(
    ([, number]) => number === code - 128,
  )?.[0];
  return signal ? `exit code ${code} (signal ${signal})` : `exit code ${code}`;
}
