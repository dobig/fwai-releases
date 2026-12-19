import { describe, expect, it } from "vite-plus/test";

import { classify } from "../../sync/settle/fileClasses.ts";
import { decide, type PathFacts } from "./precedence.ts";

const facts = (path: string, patch: Partial<PathFacts>): PathFacts => ({
  path,
  classified: classify(path),
  ancestor: "a",
  local: "l",
  cloud: "c",
  newer: null,
  ...patch,
});

const one = (entry: PathFacts, handoff = false) => decide([entry], handoff)[0];

describe("the precedence chain", () => {
  it("1. the same outcome on both sides settles silently with the cloud's bytes", () => {
    expect(one(facts("x", { local: "same", cloud: "same" }))).toMatchObject({
      winner: "cloud",
      rule: "identical",
      silent: true,
    });
  });

  it("2. the only side that changed anything that matters wins silently, either way", () => {
    expect(one(facts("x", { local: "a" }))).toMatchObject({
      winner: "cloud",
      rule: "sole-writer",
      silent: true,
    });
    expect(one(facts("x", { cloud: "a" }), false)).toMatchObject({
      winner: "local",
      rule: "sole-writer",
      silent: true,
    });
  });

  it("2. an ancestor never seen here gives no sole writer", () => {
    expect(one(facts(".git/index", { ancestor: undefined, cloud: "a" }))).toMatchObject({
      rule: "ambient",
    });
  });

  it("3. a version that supersedes the other wins silently", () => {
    expect(one(facts(".git/refs/heads/main", { newer: "local" }))).toMatchObject({
      winner: "local",
      rule: "monotonic",
      silent: true,
    });
  });

  it("4. inside run_on_local the computer wins whatever the class", () => {
    for (const path of ["src/gen.ts", ".git/index", "app.sqlite", ".git/logs/HEAD"]) {
      expect(one(facts(path, {}), true)).toMatchObject({
        winner: "local",
        rule: "handoff",
        silent: false,
      });
    }
  });

  it("4 comes after 1-3: a handoff does not override a lossless answer", () => {
    expect(one(facts("x", { local: "a" }), true)).toMatchObject({ winner: "cloud", silent: true });
  });

  it("6. with no signal the cloud wins and the loser is kept", () => {
    expect(one(facts("notes.md", {}))).toMatchObject({
      winner: "cloud",
      rule: "ambient",
      silent: false,
    });
  });

  it("5. a repository's index and merge state follow its refs' winner", () => {
    const decided = decide(
      [
        facts(".git/index", {}),
        facts(".git/refs/heads/main", { newer: "local" }),
        facts(".git/MERGE_HEAD", {}),
        facts("sub/.git/index", {}),
      ],
      false,
    );
    expect(decided.map((entry) => [entry.path, entry.winner, entry.rule])).toEqual([
      [".git/index", "local", "group"],
      [".git/refs/heads/main", "local", "monotonic"],
      [".git/MERGE_HEAD", "local", "group"],
      // Another repository is its own group.
      ["sub/.git/index", "cloud", "ambient"],
    ]);
  });

  it("5. HEAD leads its repository's group", () => {
    const decided = decide(
      [facts(".git/refs/heads/main", { newer: "cloud" }), facts(".git/HEAD", { cloud: "a" })],
      false,
    );
    expect(decided.map((entry) => entry.winner)).toEqual(["local", "local"]);
  });

  it("5. a database's journals follow the database", () => {
    const decided = decide(
      [facts("data/app.sqlite-wal", {}), facts("data/app.sqlite", { cloud: "a" })],
      false,
    );
    expect(decided.map((entry) => [entry.path, entry.winner, entry.rule])).toEqual([
      ["data/app.sqlite-wal", "local", "group"],
      ["data/app.sqlite", "local", "sole-writer"],
    ]);
  });
});
