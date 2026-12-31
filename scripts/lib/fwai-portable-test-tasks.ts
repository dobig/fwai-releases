// oxlint-disable effecttsgo/node-builtin-import -- Vite loads this before dependency installation and service initialization.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";

// `vp test` runs Vitest by its absolute path and Vite Task keys a result by that command, so another
// checkout never hits. fwai CI (docs/fwai/release.md, "Server test cache") runs the same Vitest by a
// relative path, with `vp test`'s VP_VERSION, and an empty VITE_CACHE_PATH: Vite records every
// VITE_* value as an input, and this one names each job's own copy.
const marker = "T3CODE_FWAI_PORTABLE_TESTS";
const vpTest = /(^|\s)vp test run(?=\s|$)/;

export function fwaiPortableTestTasks<Task extends { command: string; cwd?: string }>(
  tasks: Record<string, Task>,
  env = process.env,
  root = NodePath.resolve(import.meta.dirname, "../.."),
): Record<string, Task> {
  if (env[marker] !== "1") return tasks;
  const entries = Object.entries(tasks);
  if (!entries.some(([, task]) => vpTest.test(task.command))) return tasks;
  // Where `vp test` finds it: the Vitest bundled with vite-plus (vite-plus's resolveBundled).
  const vitePlus = NodeFS.realpathSync(NodePath.join(root, "node_modules/vite-plus/package.json"));
  const manifest = NodeModule.createRequire(vitePlus).resolve("vitest/package.json");
  const { bin } = JSON.parse(NodeFS.readFileSync(manifest, "utf8")) as {
    bin: string | Record<string, string>;
  };
  const vitest = NodePath.join(
    NodePath.dirname(manifest),
    typeof bin === "string" ? bin : bin.vitest!,
  );
  const { version } = JSON.parse(NodeFS.readFileSync(vitePlus, "utf8")) as { version: string };
  return Object.fromEntries(
    entries.map(([name, task]) => {
      if (!vpTest.test(task.command)) return [name, task];
      const relative = NodePath.relative(NodePath.join(root, task.cwd ?? ""), vitest);
      const command = task.command.replace(
        vpTest,
        (_, space: string) =>
          `${space}VP_VERSION=${version} VITE_CACHE_PATH= node '${relative.replaceAll("\\", "/")}' run`,
      );
      return [name, { ...task, command }];
    }),
  );
}

type TaskConfig = { command: string; cwd?: string };

/** Applies fwaiPortableTestTasks to `run.tasks` once the config has loaded. */
export function fwaiPortableTestsPlugin() {
  return {
    name: "fwai:portable-tests",
    config(config: { run?: { tasks?: Record<string, unknown> } }) {
      const tasks = config.run?.tasks;
      if (!tasks) return;
      const rewritable = Object.fromEntries(
        Object.entries(tasks).filter(
          (entry): entry is [string, TaskConfig] =>
            typeof entry[1] === "object" &&
            entry[1] !== null &&
            typeof (entry[1] as { command?: unknown }).command === "string",
        ),
      );
      Object.assign(tasks, fwaiPortableTestTasks(rewritable));
    },
  };
}
