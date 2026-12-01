// @effect-diagnostics nodeBuiltinImport:off -- Exercise the CLI with isolated executable fixtures.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeStream from "node:stream";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { TRIAGE_PROMPT_FILE_NAME } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { Command } from "effect/cli";
import * as TestConsole from "effect/testing/TestConsole";
import { expect, vi } from "vite-plus/test";

import { triageCommand } from "./triage.ts";
import { buildTriageLaunchPrompt } from "../triage/triagePrompt.ts";
import { matchAgentAnswer, pickAgent } from "./triage.ts";

// fwai: `fwai triage` is not registered in the CLI (docs/fwai/upstream.md, Feedback); test the
// command it keeps on its own.
const cli = Command.make("fwai").pipe(Command.withSubcommands([triageCommand]));

it.each([
  { answer: "2", picked: "codex" },
  { answer: " 1 ", picked: "claude" },
  { answer: "CLAUDE", picked: "claude" },
  { answer: "1.5", picked: undefined },
  { answer: "1x", picked: undefined },
  { answer: "2codex", picked: undefined },
  { answer: "3", picked: undefined },
])("the agent picker reads $answer as $picked", ({ answer, picked }) => {
  expect(matchAgentAnswer([{ id: "claude" }, { id: "codex" }], answer)?.id).toBe(picked);
});

it.effect.each([
  { label: "Ctrl+C", key: "\x03" },
  { label: "Ctrl+D", key: "\x04" },
  { label: "an invalid choice and Ctrl+C", key: "9\r\x03" },
  { label: "an invalid choice and Ctrl+D", key: "9\r\x04" },
])("returns undefined when the agent picker is cancelled with $label", ({ key }) =>
  Effect.gen(function* () {
    const input = new NodeStream.PassThrough();
    const output = Object.assign(new NodeStream.PassThrough(), { isTTY: true });
    output.once("data", () => input.write(key));

    const picked = yield* pickAgent(
      [
        { id: "claude", label: "Claude Code" },
        { id: "codex", label: "Codex" },
      ],
      input,
      output,
    );

    assert.isUndefined(picked);
  }),
);

it.effect.each([
  { label: "no answer", lines: [], picked: undefined },
  { label: "an invalid answer", lines: ["99\n"], picked: undefined },
  { label: "an invalid answer and then a valid one", lines: ["9\n", "2\n"], picked: "codex" },
])("the agent picker returns $picked when input ends after $label", ({ lines, picked }) =>
  Effect.gen(function* () {
    const input = NodeStream.Readable.from(lines.map((line) => Promise.resolve(line)));

    const agent = yield* pickAgent(
      [
        { id: "claude", label: "Claude Code" },
        { id: "codex", label: "Codex" },
      ],
      input,
      new NodeStream.PassThrough(),
    );

    assert.strictEqual(agent?.id, picked);
  }),
);

const FAILING_AGENT_POSIX = `#!/bin/sh
echo "Error: There is not enough space on the disk. (os error 112)" >&2
exit 1
`;
const FAILING_AGENT_WINDOWS = `@echo Error: There is not enough space on the disk. (os error 112) 1>&2
@exit /b 1
`;

it.live("a failed agent launch points at the prompt it could not run", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-triage-cli-" });
    const binDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-triage-bin-" });
    const codexHome = NodePath.join(baseDir, "codex-home");
    NodeFS.writeFileSync(NodePath.join(binDir, "codex"), FAILING_AGENT_POSIX, { mode: 0o755 });
    NodeFS.writeFileSync(NodePath.join(binDir, "codex.cmd"), FAILING_AGENT_WINDOWS);
    yield* Effect.acquireRelease(
      // PATH holds only the fake agent, so a broken fixture can never fall through to a real codex.
      Effect.sync(() => {
        vi.stubEnv("PATH", binDir);
        vi.stubEnv("CODEX_HOME", codexHome);
      }),
      () => Effect.sync(() => vi.unstubAllEnvs()),
    );
    const previousExitCode = process.exitCode;
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        process.exitCode = previousExitCode;
      }),
    );

    yield* Command.runWith(cli, { version: "0.0.0" })([
      "triage",
      "--agent",
      "codex",
      "--base-dir",
      baseDir,
    ]);
    const output = (yield* TestConsole.logLines).join("\n");

    assert.equal(process.exitCode, 1);
    const promptFilePath = NodeFS.readdirSync(baseDir, { recursive: true, encoding: "utf8" })
      .filter((entry) => NodePath.basename(entry) === TRIAGE_PROMPT_FILE_NAME)
      .map((entry) => NodePath.join(baseDir, entry))[0];
    assert.isDefined(promptFilePath);
    assert.include(output, promptFilePath);
    assert.include(output, buildTriageLaunchPrompt(promptFilePath));
    assert.include(output, NodePath.join(NodePath.dirname(promptFilePath), "context.md"));
    assert.include(output, `Codex keeps its state in ${codexHome}.`);
    assert.include(output, "set CODEX_HOME to a folder on another drive");
  }).pipe(
    Effect.provide(
      Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer, TestConsole.layer),
    ),
  ),
);

it.live.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "starts an agent found through a relative PATH entry from the session directory",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const binDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-triage-bin-" });
      // Relative to this process, as an entry like "." is to the server that checked it.
      const relativeBinDir = NodePath.relative(process.cwd(), binDir);
      // Nested deeper than the entry climbs, so from the session directory it leads nowhere.
      const climbs = relativeBinDir.split(NodePath.sep).filter((part) => part === "..").length;
      const baseDir = NodePath.join(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-triage-cli-" }),
        ...Array.from({ length: climbs }, () => "nested"),
      );
      NodeFS.mkdirSync(baseDir, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(binDir, "codex"), FAILING_AGENT_POSIX, { mode: 0o755 });
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          vi.stubEnv("PATH", relativeBinDir);
          vi.stubEnv("CODEX_HOME", NodePath.join(baseDir, "codex-home"));
        }),
        () => Effect.sync(() => vi.unstubAllEnvs()),
      );
      const previousExitCode = process.exitCode;
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          process.exitCode = previousExitCode;
        }),
      );

      yield* Command.runWith(cli, { version: "0.0.0" })([
        "triage",
        "--agent",
        "codex",
        "--base-dir",
        baseDir,
      ]);

      // The fake agent ran and exited 1, rather than failing to start.
      assert.equal(process.exitCode, 1);
      assert.include((yield* TestConsole.logLines).join("\n"), "Codex exited with code 1.");
    }).pipe(
      Effect.provide(
        Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer, TestConsole.layer),
      ),
    ),
);
