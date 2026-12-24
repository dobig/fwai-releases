import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type { PlatformError } from "effect/PlatformError";

import {
  AGENT_COLLEAGUES,
  COLLEAGUE_NOTES_MAX_LENGTH,
  PREVIOUS_AGENT_INSTRUCTIONS,
  readColleagueNotes,
  upgradeAgentFiles,
  writeAgentFiles,
} from "./personalAgentFiles.ts";
import { AGENT_INSTRUCTIONS, AGENT_MEMORY } from "./personalAgentPolicy.ts";

const inAgentFolder = <A, E>(
  body: (input: {
    readonly directory: string;
    readonly write: (name: string, text: string) => Effect.Effect<void, PlatformError>;
    readonly read: (name: string) => Effect.Effect<string, PlatformError>;
    readonly exists: (name: string) => Effect.Effect<boolean, PlatformError>;
  }) => Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>,
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "fwai-agent-files-" });
    return yield* body({
      directory,
      write: (name, text) => fileSystem.writeFileString(path.join(directory, name), text),
      read: (name) => fileSystem.readFileString(path.join(directory, name)),
      exists: (name) => fileSystem.exists(path.join(directory, name)),
    });
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

describe("the personal agent's folder", () => {
  it.effect("upgrades an older agent: adds COLLEAGUES.md, keeps MEMORY.md as it was", () =>
    inAgentFolder(({ directory, write, read, exists }) =>
      Effect.gen(function* () {
        const memory = "# Memory\n\nPayroll moves to March. Do not tell anyone.\n";
        yield* write("AGENTS.md", PREVIOUS_AGENT_INSTRUCTIONS[1]!);
        yield* write("MEMORY.md", memory);
        expect(yield* exists("COLLEAGUES.md")).toBe(false);
        yield* upgradeAgentFiles(directory);
        expect(yield* read("COLLEAGUES.md")).toBe(AGENT_COLLEAGUES);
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

  it.effect("keeps an AGENTS.md and a COLLEAGUES.md the owner changed", () =>
    inAgentFolder(({ directory, write, read }) =>
      Effect.gen(function* () {
        const instructions = `${PREVIOUS_AGENT_INSTRUCTIONS[0]}\nAlways answer in French.\n`;
        yield* write("AGENTS.md", instructions);
        yield* write("COLLEAGUES.md", "I own billing.\n");
        yield* upgradeAgentFiles(directory);
        expect(yield* read("AGENTS.md")).toBe(instructions);
        expect(yield* read("COLLEAGUES.md")).toBe("I own billing.\n");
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

  it.effect("starts a new agent with all three files", () =>
    inAgentFolder(({ directory, read }) =>
      Effect.gen(function* () {
        yield* writeAgentFiles(directory);
        expect(yield* read("AGENTS.md")).toBe(AGENT_INSTRUCTIONS);
        expect(yield* read("MEMORY.md")).toBe(AGENT_MEMORY);
        expect(yield* read("COLLEAGUES.md")).toBe(AGENT_COLLEAGUES);
      }),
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
