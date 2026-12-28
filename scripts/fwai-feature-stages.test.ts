// oxlint-disable effecttsgo/node-builtin-import -- Loads the table from commits of a throwaway git repository.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  describeFeatureStageChanges,
  FEATURE_TABLE_PATH,
  featureStageChanges,
  loadFeatureTable,
} from "./fwai-feature-stages.ts";

const realTable = NodeFS.readFileSync(
  NodePath.join(import.meta.dirname, "..", FEATURE_TABLE_PATH),
  "utf8",
);

/** The real table file with its entries replaced. */
const tableFile = (entries: Record<string, string>) =>
  realTable.replace(
    /export const FWAI_FEATURE_STAGES = \{[\s\S]*?\} as const/u,
    `export const FWAI_FEATURE_STAGES = {\n${Object.entries(entries)
      .map(([feature, stage]) => `  ${feature}: "${stage}",`)
      .join("\n")}\n} as const`,
  );

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) NodeFS.rmSync(root, { recursive: true, force: true });
});

function repo() {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fwai-feature-stages-"));
  roots.push(root);
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")),
  );
  const git = (...args: string[]) =>
    NodeChildProcess.execFileSync("git", args, {
      cwd: root,
      encoding: "utf8",
      env: { ...env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com" },
    }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.name", "t");
  git("config", "user.email", "t@example.com");
  const commit = (entries: Record<string, string> | undefined) => {
    const file = NodePath.join(root, FEATURE_TABLE_PATH);
    NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
    if (entries === undefined) NodeFS.writeFileSync(NodePath.join(root, "other.txt"), "x\n");
    else NodeFS.writeFileSync(file, tableFile(entries));
    git("add", ".");
    git("commit", "-q", "-m", "c");
    return git("rev-parse", "HEAD");
  };
  const cli = (target: string, base: string, rev: string) =>
    NodeChildProcess.execFileSync(
      process.execPath,
      [NodePath.join(import.meta.dirname, "fwai-feature-stages.ts"), target, base, rev],
      { cwd: root, encoding: "utf8" },
    );
  return { root, commit, cli };
}

describe("featureStageChanges", () => {
  it("lists a feature moved up to the target as newly open, and the rest as still closed", () => {
    const changes = featureStageChanges(
      { focus: "dev", board: "dev", wiki: "staging" },
      { focus: "staging", board: "dev", wiki: "staging", fresh: "prod" },
      "staging",
    );
    expect(changes.opened).toEqual([
      { feature: "focus", stage: "staging", was: "dev" },
      { feature: "fresh", stage: "prod", was: undefined },
    ]);
    expect(changes.stillClosed).toEqual([{ feature: "board", stage: "dev" }]);
    expect(changes.closed).toEqual([]);
  });

  it("counts a removed switch as newly open where it was closed, and a move back as closed", () => {
    const changes = featureStageChanges(
      { done: "staging", back: "prod" },
      { back: "staging" },
      "prod",
    );
    expect(changes.unswitched).toEqual([{ feature: "done", was: "staging" }]);
    expect(changes.closed).toEqual([{ feature: "back", stage: "staging", was: "prod" }]);
    expect(changes.opened).toEqual([]);
  });
});

describe("node scripts/fwai-feature-stages.ts", () => {
  it("reads each commit's table and lists what a stage change opens", async () => {
    const { root, commit, cli } = repo();
    const before = commit({ focus: "staging", board: "dev" });
    const after = commit({ focus: "prod", board: "staging" });
    expect(await loadFeatureTable(before, root)).toEqual({ focus: "staging", board: "dev" });
    expect(cli("staging", before, after)).toBe(
      [
        "newly open on staging:",
        "- board (staging, was dev)",
        "still closed on staging:",
        "- none",
        "",
      ].join("\n"),
    );
    expect(cli("prod", before, after)).toContain(
      "newly open on prod:\n- focus (prod, was staging)\nstill closed on prod:\n- board (staging)\n",
    );
  });

  it("says when the target's commit has no table to compare with", () => {
    const { commit, cli } = repo();
    const before = commit(undefined);
    const after = commit({ focus: "staging" });
    expect(cli("staging", before, after)).toContain(
      "open on staging (origin/staging has no feature table to compare with):\n- focus (staging)\nnewly open on staging:\n- none\n",
    );
  });
});

describe("describeFeatureStageChanges", () => {
  it("names a removed switch", () => {
    expect(
      describeFeatureStageChanges(
        featureStageChanges({ done: "staging" }, {}, "prod"),
        "prod",
        true,
      ),
    ).toContain("- done (switch removed, was staging)");
  });
});
