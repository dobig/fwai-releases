// oxlint-disable effecttsgo/node-builtin-import -- runs scripts/test-cached.ts on fixture test files in isolated subprocesses.
import { describe, expect, it, vi } from "vite-plus/test";
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { fwaiFinishCachedTests } from "./fwai-cached-test-results.ts";

const repo = NodePath.resolve(import.meta.dirname, "../..");
const scripts = [
  "test-cached.ts",
  "lib/cached-tests.ts",
  "lib/cli-test-files.ts",
  "lib/sharded-tests.ts",
  "lib/fwai-cached-test-results.ts",
];
const header = `import {test,expect} from "vite-plus/test"; import * as fs from "node:fs"; fs.appendFileSync(new URL("runs.log", import.meta.url), import.meta.filename.split("/").pop() + "\\n");`;
const rendezvous = (file: string) =>
  `await new Promise((resolve) => { const w = fs.watch(import.meta.dirname, () => fs.existsSync(new URL(${JSON.stringify(file)}, import.meta.url)) && (w.close(), resolve())); fs.existsSync(new URL(${JSON.stringify(file)}, import.meta.url)) && (w.close(), resolve()); });`;

async function runCachedTests(files: Record<string, string>, concurrency: number) {
  const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "fwai-cached-results-"));
  try {
    await NodeFSP.mkdir(NodePath.join(directory, "scripts/lib"), { recursive: true });
    await NodeFSP.mkdir(NodePath.join(directory, "node_modules/.bin"), { recursive: true });
    for (const file of scripts) {
      await NodeFSP.copyFile(
        NodePath.join(repo, "scripts", file),
        NodePath.join(directory, "scripts", file),
      );
    }
    await NodeFSP.symlink(
      NodePath.join(repo, "node_modules/vite-plus"),
      NodePath.join(directory, "node_modules/vite-plus"),
      "dir",
    );
    await NodeFSP.symlink(
      NodePath.join(repo, "node_modules/.bin/vp"),
      NodePath.join(directory, "node_modules/.bin/vp"),
    );
    await NodeFSP.writeFile(NodePath.join(directory, "package.json"), '{"type":"module"}');
    await NodeFSP.writeFile(NodePath.join(directory, ".gitignore"), "node_modules\ncache\n");
    // Vitest's own exit code when a run fails without a failed assertion.
    await NodeFSP.writeFile(
      NodePath.join(directory, "exit-code.ts"),
      'export default () => () => { if (process.argv.some((arg) => arg.endsWith("exit-code.test.ts"))) process.exit(3); };',
    );
    await NodeFSP.writeFile(
      NodePath.join(directory, "vite.config.ts"),
      'import {cachedTestInclude, cachedTestTasks} from "./scripts/lib/cached-tests.ts"; export default {run:{tasks:cachedTestTasks(process.env.T3_CACHED_TESTS)},test:{include:(await cachedTestInclude()) ?? ["**/*.test.ts"],globalSetup:["./exit-code.ts"],testTimeout:600000}};',
    );
    for (const [name, body] of Object.entries(files)) {
      await NodeFSP.writeFile(NodePath.join(directory, name), `${header}\n${body}`);
    }
    NodeChildProcess.execFileSync("git", ["init", "-q"], { cwd: directory });
    const summaryFile = NodePath.join(directory, "summary.md");
    const { T3_CACHED_TESTS: _, ...env } = process.env;
    const output: Array<Buffer> = [];
    const status = await new Promise<number | null>((resolve, reject) => {
      const child = NodeChildProcess.spawn(
        process.execPath,
        [NodePath.join(directory, "scripts/test-cached.ts"), "--concurrency", String(concurrency)],
        {
          cwd: directory,
          env: {
            ...env,
            NODE_OPTIONS: "",
            VP_REMOTE_CACHE: "off",
            VITE_CACHE_PATH: NodePath.join(directory, "cache"),
            GITHUB_STEP_SUMMARY: summaryFile,
            PATH: `${NodePath.join(directory, "node_modules/.bin")}${NodePath.delimiter}${process.env.PATH}`,
          },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      child.stdout.on("data", (chunk: Buffer) => output.push(chunk));
      child.stderr.on("data", (chunk: Buffer) => output.push(chunk));
      child.once("error", reject);
      child.once("close", resolve);
    });
    const runs = (await NodeFSP.readFile(NodePath.join(directory, "runs.log"), "utf8"))
      .trim()
      .split("\n")
      .toSorted();
    const stdout = Buffer.concat(output).toString("utf8");
    const report = stdout.slice(stdout.lastIndexOf("Test files: "));
    return { status, runs, stdout, report, summary: await NodeFSP.readFile(summaryFile, "utf8") };
  } finally {
    await NodeFSP.rm(directory, { recursive: true, force: true });
  }
}

describe("fwaiFinishCachedTests", () => {
  it("runs every file once after failures anywhere and names each failed file and how it ended", async () => {
    const pass = 'test("passes", () => expect(1).toBe(1));';
    const result = await runCachedTests(
      {
        "a.test.ts": pass,
        "assertion.test.ts": 'test("fails", () => expect(1).toBe(2));',
        "exit-code.test.ts": pass,
        "signal.test.ts": 'test("dies", () => { process.kill(process.ppid, "SIGKILL"); });',
        "g.test.ts": pass,
      },
      1,
    );
    expect(result.status).not.toBe(0);
    expect(result.runs).toEqual([
      "a.test.ts",
      "assertion.test.ts",
      "exit-code.test.ts",
      "g.test.ts",
      "signal.test.ts",
    ]);
    expect(result.report).toMatch(/^Test files: 2 passed, 3 failed, 0 without a result/);
    expect(result.report).toContain("  assertion.test.ts: exit code 1\n");
    expect(result.report).toContain("  exit-code.test.ts: exit code 3\n");
    expect(result.report).toContain("  signal.test.ts: exit code 137 (signal SIGKILL)\n");
    expect(result.summary).toContain("- `signal.test.ts: exit code 137 (signal SIGKILL)`");
    for (const line of [
      "fwai: failed: assertion.test.ts: exit code 1\n",
      "fwai: failed: exit-code.test.ts: exit code 3\n",
      "fwai: failed: signal.test.ts: exit code 137 (signal SIGKILL)\n",
    ]) {
      expect(result.stdout).toContain(line);
    }
    // The first round's failure is named before the next round starts, not only at the end.
    expect(result.stdout.indexOf("fwai: failed: ")).toBeLessThan(
      result.stdout.indexOf("running them again"),
    );
  });

  it("runs files stopped by another file's failure again and passes when everything passes", async () => {
    const result = await runCachedTests(
      {
        "blocked.test.ts": `test("passes once the killer has run", async () => { if (!fs.existsSync(new URL("killer.done", import.meta.url))) { fs.writeFileSync(new URL("blocked.started", import.meta.url), ""); await new Promise(() => {}); } });`,
        "killer.test.ts": `test("dies while blocked runs", async () => { ${rendezvous("blocked.started")} fs.writeFileSync(new URL("killer.done", import.meta.url), ""); process.kill(process.ppid, "SIGKILL"); });`,
        "pass.test.ts": 'test("passes", () => expect(1).toBe(1));',
      },
      2,
    );
    expect(result.status).not.toBe(0);
    expect(result.runs).toEqual([
      "blocked.test.ts",
      "blocked.test.ts",
      "killer.test.ts",
      "pass.test.ts",
    ]);
    expect(result.report).toMatch(/^Test files: 2 passed, 1 failed, 0 without a result/);
    expect(result.report).toContain("Failed:\n  killer.test.ts: exit code 137 (signal SIGKILL)\n");
    expect(result.report).toContain(
      "Stopped when another file failed, then run again:\n  blocked.test.ts: passed",
    );

    const passing = await runCachedTests({ "pass.test.ts": 'test("passes", () => {});' }, 2);
    expect(passing.status).toBe(0);
    expect(passing.runs).toEqual(["pass.test.ts"]);
    expect(passing.report).toMatch(/^Test files: 1 passed, 0 failed, 0 without a result \(1 run\)/);
  });

  it("says when vp run passed but a file could not be matched in its summary", async () => {
    const cache = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "fwai-cached-results-"));
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await NodeFSP.mkdir(NodePath.join(cache, "summary"));
      await NodeFSP.writeFile(
        NodePath.join(cache, "summary/last-summary.json"),
        JSON.stringify({
          tasks: [
            { task_name: "test-cache:run", command: 'node -e "" r1' },
            {
              task_name: "test-cache:0",
              command: "vp test run 'a.test.ts'",
              result: { CacheHit: {} },
            },
          ],
        }),
      );
      const status = fwaiFinishCachedTests({
        root: cache,
        env: {
          T3_CACHED_TESTS: JSON.stringify({ run: "r1", files: ["a.test.ts", "b.test.ts"] }),
          VITE_CACHE_PATH: cache,
        },
        concurrency: 1,
        result: { status: 0, signal: null },
      });
      expect(status).toBe(1);
      expect(log.mock.calls.join("\n")).toContain(
        "fwai: vp run passed, but 1 file could not be matched in vp's summary (a fault in this script, not a test): b.test.ts",
      );
    } finally {
      log.mockRestore();
      await NodeFSP.rm(cache, { recursive: true, force: true });
    }
  });
});
