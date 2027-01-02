import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type { PlatformError } from "effect/PlatformError";

import { FwaiFeatureGate } from "../fwai/fwaiFeatureGate.ts";
import {
  AGENT_COLLEAGUES,
  AGENT_ICON,
  COLLEAGUE_NOTES_MAX_LENGTH,
  PREVIOUS_AGENT_COLLEAGUES,
  PREVIOUS_AGENT_INSTRUCTIONS,
  PREVIOUS_AGENT_MEMORY,
  PREVIOUS_AGENT_WORK,
  readColleagueNotes,
  upgradeAgentFiles,
  writeAgentFiles,
} from "./personalAgentFiles.ts";
import {
  AGENT_INSTRUCTIONS,
  AGENT_INSTRUCTIONS_WITH_JOBS,
  AGENT_MEMORY,
  AGENT_WORK,
} from "./personalAgentPolicy.ts";

const inAgentFolder = <A, E>(
  body: (input: {
    readonly directory: string;
    readonly write: (name: string, text: string) => Effect.Effect<void, PlatformError>;
    readonly read: (name: string) => Effect.Effect<string, PlatformError>;
    readonly exists: (name: string) => Effect.Effect<boolean, PlatformError>;
  }) => Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>,
  jobs = false,
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "fwai-agent-files-" });
    return yield* body({
      directory,
      write: (name, text) =>
        fileSystem
          .makeDirectory(path.dirname(path.join(directory, name)), { recursive: true })
          .pipe(Effect.andThen(fileSystem.writeFileString(path.join(directory, name), text))),
      read: (name) => fileSystem.readFileString(path.join(directory, name)),
      exists: (name) => fileSystem.exists(path.join(directory, name)),
    });
  }).pipe(
    Effect.scoped,
    Effect.provide(NodeServices.layer),
    Effect.provideService(FwaiFeatureGate, {
      environment: "prod",
      stages: { botJobs: jobs ? "prod" : "dev" },
      rpcs: {},
      httpPaths: {},
    }),
  );

describe("the personal agent's folder", () => {
  it.effect(
    "upgrades an older agent: adds COLLEAGUES.md and WORK.md, keeps MEMORY.md as it was",
    () =>
      inAgentFolder(({ directory, write, read, exists }) =>
        Effect.gen(function* () {
          const memory = "# Memory\n\nPayroll moves to March. Do not tell anyone.\n";
          yield* write("AGENTS.md", PREVIOUS_AGENT_INSTRUCTIONS[1]!);
          yield* write("MEMORY.md", memory);
          expect(yield* exists("COLLEAGUES.md")).toBe(false);
          yield* upgradeAgentFiles(directory);
          expect(yield* read("COLLEAGUES.md")).toBe(AGENT_COLLEAGUES);
          expect(yield* read("WORK.md")).toBe(AGENT_WORK);
          expect(yield* read("MEMORY.md")).toBe(memory);
          expect(yield* read("AGENTS.md")).toBe(AGENT_INSTRUCTIONS);
        }),
      ),
  );

  it.effect("upgrades AGENTS.md when two upgrades race to add COLLEAGUES.md", () =>
    inAgentFolder(({ directory, write, read }) =>
      Effect.gen(function* () {
        yield* write("AGENTS.md", PREVIOUS_AGENT_INSTRUCTIONS[1]!);
        yield* Effect.all([upgradeAgentFiles(directory), upgradeAgentFiles(directory)], {
          concurrency: "unbounded",
        });
        expect(yield* read("COLLEAGUES.md")).toBe(AGENT_COLLEAGUES);
        expect(yield* read("AGENTS.md")).toBe(AGENT_INSTRUCTIONS);
      }),
    ),
  );

  it.effect("keeps an AGENTS.md, COLLEAGUES.md and WORK.md that were changed", () =>
    inAgentFolder(({ directory, write, read }) =>
      Effect.gen(function* () {
        const instructions = `${PREVIOUS_AGENT_INSTRUCTIONS[0]}\nAlways answer in French.\n`;
        yield* write("AGENTS.md", instructions);
        yield* write("COLLEAGUES.md", "I own billing.\n");
        yield* write("WORK.md", "# Work\n\n## Billing export\n");
        yield* upgradeAgentFiles(directory);
        expect(yield* read("AGENTS.md")).toBe(instructions);
        expect(yield* read("COLLEAGUES.md")).toBe("I own billing.\n");
        expect(yield* read("WORK.md")).toBe("# Work\n\n## Billing export\n");
      }),
    ),
  );

  it.effect("recognizes each AGENTS.md fwai wrote before, line endings aside", () =>
    inAgentFolder(({ directory, write, read }) =>
      Effect.gen(function* () {
        for (const previous of PREVIOUS_AGENT_INSTRUCTIONS) {
          yield* write("AGENTS.md", previous.replaceAll("\n", "\r\n"));
          yield* upgradeAgentFiles(directory);
          expect(yield* read("AGENTS.md")).toBe(AGENT_INSTRUCTIONS);
        }
      }),
    ),
  );

  it.effect(
    "calls the agent fwai Bot in the files fwai wrote, not in ones their owner changed",
    () =>
      inAgentFolder(({ directory, write, read }) =>
        Effect.gen(function* () {
          const readme = (name: string) =>
            `<img src="assets/icon.svg" width="64" height="64" alt="">\n\n# ${name}\n\nCreated in [fwai](https://github.com/dobig/fwai-releases).\n`;
          yield* write("MEMORY.md", PREVIOUS_AGENT_MEMORY);
          yield* write("WORK.md", PREVIOUS_AGENT_WORK);
          yield* write("COLLEAGUES.md", PREVIOUS_AGENT_COLLEAGUES);
          yield* write("README.md", readme("Personal agent"));
          expect(yield* readColleagueNotes(directory)).toBeNull();
          yield* upgradeAgentFiles(directory);
          expect(yield* read("MEMORY.md")).toBe(AGENT_MEMORY);
          expect(yield* read("WORK.md")).toBe(AGENT_WORK);
          expect(yield* read("COLLEAGUES.md")).toBe(AGENT_COLLEAGUES);
          expect(yield* read("README.md")).toBe(readme("fwai Bot"));
          const initials = (text: string) =>
            `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">\n  <text x="32">${text}</text>\n</svg>\n`;
          for (const [icon, after] of [
            [initials("PA"), AGENT_ICON],
            [initials("FB"), AGENT_ICON],
            [initials("ZR"), initials("ZR")],
          ] as const) {
            yield* write("assets/icon.svg", icon);
            yield* upgradeAgentFiles(directory);
            expect(yield* read("assets/icon.svg")).toBe(after);
          }
          for (const [name, previous] of [
            ["MEMORY.md", PREVIOUS_AGENT_MEMORY],
            ["README.md", readme("Personal agent")],
          ] as const) {
            yield* write(name, `${previous}\nMine.\n`);
            yield* upgradeAgentFiles(directory);
            expect(yield* read(name)).toBe(`${previous}\nMine.\n`);
          }
        }),
      ),
  );

  it.effect("starts a new agent with all four files", () =>
    inAgentFolder(({ directory, read }) =>
      Effect.gen(function* () {
        yield* writeAgentFiles(directory);
        expect(yield* read("AGENTS.md")).toBe(AGENT_INSTRUCTIONS);
        expect(yield* read("MEMORY.md")).toBe(AGENT_MEMORY);
        expect(yield* read("WORK.md")).toBe(AGENT_WORK);
        expect(yield* read("COLLEAGUES.md")).toBe(AGENT_COLLEAGUES);
      }),
    ),
  );

  it.effect("with jobs has no WORK.md of its own, keeps the one there is, and goes back", () =>
    inAgentFolder(
      ({ directory, write, read, exists }) =>
        Effect.gen(function* () {
          expect(AGENT_INSTRUCTIONS_WITH_JOBS).not.toBe(AGENT_INSTRUCTIONS);
          yield* writeAgentFiles(directory);
          yield* upgradeAgentFiles(directory);
          expect(yield* exists("WORK.md")).toBe(false);
          expect(yield* read("AGENTS.md")).toBe(AGENT_INSTRUCTIONS_WITH_JOBS);
          yield* write("AGENTS.md", AGENT_INSTRUCTIONS);
          yield* write("WORK.md", "# Work\n\n## Billing export\n");
          yield* upgradeAgentFiles(directory);
          expect(yield* read("AGENTS.md")).toBe(AGENT_INSTRUCTIONS_WITH_JOBS);
          expect(yield* read("WORK.md")).toBe("# Work\n\n## Billing export\n");
        }),
      true,
    ).pipe(
      Effect.andThen(
        inAgentFolder(({ directory, write, read }) =>
          Effect.gen(function* () {
            yield* write("AGENTS.md", AGENT_INSTRUCTIONS_WITH_JOBS);
            yield* upgradeAgentFiles(directory);
            expect(yield* read("AGENTS.md")).toBe(AGENT_INSTRUCTIONS);
          }),
        ),
      ),
    ),
  );

  it.effect("gives a request only notes the owner wrote, capped", () =>
    inAgentFolder(({ directory, write }) =>
      Effect.gen(function* () {
        expect(yield* readColleagueNotes(directory)).toBeNull();
        yield* write("COLLEAGUES.md", AGENT_COLLEAGUES);
        expect(yield* readColleagueNotes(directory)).toBeNull();
        yield* write("COLLEAGUES.md", "x".repeat(COLLEAGUE_NOTES_MAX_LENGTH + 500));
        const notes = (yield* readColleagueNotes(directory)) ?? "";
        expect(notes.startsWith("x".repeat(COLLEAGUE_NOTES_MAX_LENGTH))).toBe(true);
        expect(notes).toContain("only the first");
        expect(notes.length).toBeLessThan(COLLEAGUE_NOTES_MAX_LENGTH + 200);
      }),
    ),
  );
});
