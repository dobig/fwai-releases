// oxlint-disable effecttsgo/node-builtin-import -- Drives the real shell script with a fake gh.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

const script = NodePath.join(import.meta.dirname, "fwai-merge-pr.sh");
const repo = "dobig/fwai_code";
const head = "a".repeat(40);
const oldHead = "b".repeat(40);

/** Stands in for gh: reads from $FAKE_DIR/gh.json, logs every mutation to $FAKE_DIR/calls.jsonl. */
const fakeGh = String.raw`#!/usr/bin/env node
const NodeFS = require("node:fs");
const dir = process.env.FAKE_DIR;
const state = JSON.parse(NodeFS.readFileSync(dir + "/gh.json", "utf8"));
const args = process.argv.slice(2);
const log = () => NodeFS.appendFileSync(dir + "/calls.jsonl", JSON.stringify(args) + "\n");
const flag = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
if (args[0] === "pr" && args[1] === "view") {
  if (flag("-R") !== "${repo}") process.exit(3);
  const pr = state.prs[args[2]];
  if (!pr) { process.stderr.write("no pull requests found\n"); process.exit(1); }
  process.stdout.write(JSON.stringify(pr));
} else if (args[0] === "api") {
  if (!(args[1] in state.api)) { process.stderr.write("gh: Not Found (HTTP 404)\n"); process.exit(1); }
  process.stdout.write(JSON.stringify(state.api[args[1]]));
} else if (["pr merge", "pr comment", "pr edit", "issue create", "label create"].includes(args[0] + " " + args[1])) {
  log();
  if ((state.fail ?? []).includes(args[0] + " " + args[1])) { process.stderr.write("fake failure\n"); process.exit(1); }
  if (args[0] === "issue") process.stdout.write("https://github.com/${repo}/issues/999\n");
} else {
  process.stderr.write("fake gh: unsupported " + args.join(" ") + "\n");
  process.exit(9);
}
`;

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) NodeFS.rmSync(root, { recursive: true, force: true });
});

interface CheckRun {
  id: number;
  name: string;
  head_sha: string;
  status: string;
  conclusion: string | null;
  app: { slug: string };
  check_suite: { id: number };
  html_url: string;
}

interface RollupEntry {
  __typename: string;
  name?: string;
  workflowName?: string;
  status?: string;
  conclusion?: string;
  context?: string;
  state?: string;
  startedAt?: string;
}

/** One PR (#5 unless named) and the GitHub data around it; `run` executes the script against it. */
function setup() {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fwai-merge-pr-"));
  roots.push(dir);
  const bin = NodePath.join(dir, "bin");
  NodeFS.mkdirSync(bin);
  NodeFS.writeFileSync(NodePath.join(bin, "gh"), fakeGh, { mode: 0o755 });

  const pr = {
    number: 5,
    title: "feat: thing",
    url: `https://github.com/${repo}/pull/5`,
    state: "OPEN",
    isDraft: false,
    baseRefName: "main",
    headRefOid: head,
    labels: [{ name: "agent:approved" }] as Array<{ name: string }>,
    mergeable: "MERGEABLE",
    statusCheckRollup: [] as RollupEntry[],
  };
  const api: Record<string, unknown> = {};
  // GitHub answers an empty list, not 404, for a commit with no check runs.
  const checkRuns: Record<string, CheckRun[]> = { [head]: [] };
  const fail: string[] = [];
  /** fwai-ci.yml workflow runs by head sha, as `actions/workflows/fwai-ci.yml/runs?head_sha=` lists them. */
  const workflowRuns: Record<string, Array<{ status: string; runRepo: string }>> = { [head]: [] };
  let nextId = 100;

  /** A `fwai CI` check run on <sha>, in a new check suite whose workflow run is <path>. */
  const ciRun = (
    sha: string,
    status: string,
    conclusion: string | null,
    { path = ".github/workflows/fwai-ci.yml", app = "github-actions", runRepo = repo } = {},
  ) => {
    const id = nextId++;
    const suite = nextId++;
    (checkRuns[sha] ??= []).push({
      id,
      name: "fwai CI",
      head_sha: sha,
      status,
      conclusion,
      app: { slug: app },
      check_suite: { id: suite },
      html_url: `https://github.com/${repo}/runs/${id}`,
    });
    api[`repos/${repo}/actions/runs?check_suite_id=${suite}&per_page=100`] = {
      workflow_runs: [{ path, head_sha: sha, repository: { full_name: runRepo } }],
    };
    return suite;
  };
  /** A re-run attempt in an existing suite: a newer check run in the same suite. */
  const rerun = (sha: string, suite: number, status: string, conclusion: string | null) => {
    const id = nextId++;
    checkRuns[sha]!.push({
      id,
      name: "fwai CI",
      head_sha: sha,
      status,
      conclusion,
      app: { slug: "github-actions" },
      check_suite: { id: suite },
      html_url: `https://github.com/${repo}/runs/${id}`,
    });
  };

  /** A fwai-ci.yml run on <sha> that is queued or running, e.g. before its `fwai CI` job started. */
  const activeRun = (sha: string, status = "in_progress", runRepo = repo) =>
    (workflowRuns[sha] ??= []).push({ status, runRepo });

  const run = (...args: string[]) => {
    for (const [sha, runs] of Object.entries(workflowRuns)) {
      api[`repos/${repo}/actions/workflows/fwai-ci.yml/runs?head_sha=${sha}&per_page=100`] = {
        workflow_runs: runs.map((entry) => ({
          head_sha: sha,
          status: entry.status,
          repository: { full_name: entry.runRepo },
          html_url: `https://github.com/${repo}/actions/runs/1`,
        })),
      };
    }
    for (const [sha, runs] of Object.entries(checkRuns)) {
      api[`repos/${repo}/commits/${sha}/check-runs?check_name=fwai%20CI&per_page=100`] = {
        total_count: runs.length,
        check_runs: runs,
      };
    }
    NodeFS.writeFileSync(
      NodePath.join(dir, "gh.json"),
      JSON.stringify({ prs: { [String(pr.number)]: pr }, api, fail }),
    );
    NodeFS.rmSync(NodePath.join(dir, "calls.jsonl"), { force: true });
    const result = NodeChildProcess.spawnSync("bash", [script, ...args], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, FAKE_DIR: dir },
    });
    const callsFile = NodePath.join(dir, "calls.jsonl");
    const calls = NodeFS.existsSync(callsFile)
      ? NodeFS.readFileSync(callsFile, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as string[])
      : [];
    return { code: result.status, stdout: result.stdout, stderr: result.stderr, calls };
  };

  return { pr, api, fail, workflowRuns, ciRun, rerun, activeRun, run };
}

const commands = (calls: string[][]) => calls.map((call) => `${call[0]} ${call[1]}`);

describe("fwai-merge-pr.sh", () => {
  it("squash-merges an approved PR whose head passed fwai CI, pinned to that head", () => {
    const t = setup();
    t.ciRun(head, "completed", "success");
    t.pr.statusCheckRollup = [
      {
        __typename: "CheckRun",
        workflowName: "fwai CI",
        name: "fwai CI",
        status: "COMPLETED",
        conclusion: "SUCCESS",
      },
      {
        __typename: "CheckRun",
        workflowName: "fwai CI",
        name: "Build",
        status: "COMPLETED",
        conclusion: "SKIPPED",
      },
      { __typename: "StatusContext", context: "ext", state: "SUCCESS" },
    ];
    const result = t.run("5");
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    expect(result.calls).toEqual([
      ["pr", "merge", "5", "-R", repo, "--squash", "--delete-branch", "--match-head-commit", head],
    ]);
  });

  it("merges an upstream-sync PR with a merge commit", () => {
    const t = setup();
    t.ciRun(head, "completed", "success");
    t.pr.labels.push({ name: "upstream-sync" });
    const result = t.run("5");
    expect(result.code).toBe(0);
    expect(result.calls[0]).toContain("--merge");
    expect(result.calls[0]).not.toContain("--squash");
  });

  it.each([
    ["missing", () => undefined, 20, "no fwai CI check"],
    [
      "queued",
      (t: ReturnType<typeof setup>) => t.ciRun(head, "queued", null),
      22,
      "still queued or running",
    ],
    [
      "running",
      (t: ReturnType<typeof setup>) => t.ciRun(head, "in_progress", null),
      22,
      "still queued or running",
    ],
    [
      "failed",
      (t: ReturnType<typeof setup>) => t.ciRun(head, "completed", "failure"),
      23,
      "fwai CI failed",
    ],
    [
      "timed out",
      (t: ReturnType<typeof setup>) => t.ciRun(head, "completed", "timed_out"),
      23,
      "fwai CI failed",
    ],
    [
      "cancelled",
      (t: ReturnType<typeof setup>) => t.ciRun(head, "completed", "cancelled"),
      24,
      "cancelled",
    ],
    [
      "skipped",
      (t: ReturnType<typeof setup>) => t.ciRun(head, "completed", "skipped"),
      25,
      "skipped",
    ],
    [
      "passed only on an older commit",
      (t: ReturnType<typeof setup>) => t.ciRun(oldHead, "completed", "success"),
      20,
      "no fwai CI check",
    ],
    [
      "from another workflow",
      (t: ReturnType<typeof setup>) =>
        t.ciRun(head, "completed", "success", { path: ".github/workflows/sneaky.yml" }),
      21,
      "not from GitHub Actions",
    ],
    [
      "from another app",
      (t: ReturnType<typeof setup>) => t.ciRun(head, "completed", "success", { app: "some-bot" }),
      21,
      "not from GitHub Actions",
    ],
    [
      "from another repository's workflow",
      (t: ReturnType<typeof setup>) =>
        t.ciRun(head, "completed", "success", { runRepo: "someone/fork" }),
      21,
      "not from GitHub Actions",
    ],
  ])("refuses when fwai CI is %s, before any change", (_name, arrange, code, message) => {
    const t = setup();
    arrange(t);
    const result = t.run("5");
    expect(result.code).toBe(code);
    expect(result.stderr).toContain(message);
    expect(result.calls).toEqual([]);
  });

  it("uses the latest attempt when fwai CI was re-run", () => {
    const t = setup();
    const suite = t.ciRun(head, "completed", "failure");
    t.rerun(head, suite, "completed", "success");
    expect(t.run("5").code).toBe(0);

    const again = setup();
    const passedFirst = again.ciRun(head, "completed", "success");
    again.rerun(head, passedFirst, "in_progress", null);
    expect(again.run("5").code).toBe(22);
  });

  it("waits while fwai-ci.yml runs, before its fwai CI check exists or during a re-run", () => {
    const t = setup();
    t.activeRun(head);
    const result = t.run("5");
    expect(result.code).toBe(22);
    expect(result.stderr).toContain("actions/runs/1");

    const rerunning = setup();
    rerunning.ciRun(head, "completed", "failure");
    rerunning.activeRun(head, "queued");
    expect(rerunning.run("5").code).toBe(22);

    const elsewhere = setup();
    elsewhere.activeRun(head, "in_progress", "someone/fork");
    expect(elsewhere.run("5").code).toBe(20);
  });

  it("is not fooled by a fake fwai CI next to a failed real one", () => {
    const t = setup();
    t.ciRun(head, "completed", "failure");
    t.ciRun(head, "completed", "success", { path: ".github/workflows/sneaky.yml" });
    expect(t.run("5").code).toBe(23);
  });

  it.each([
    [
      "failed",
      {
        __typename: "CheckRun",
        workflowName: "fwai message channel",
        name: "tests",
        status: "COMPLETED",
        conclusion: "FAILURE",
      },
      26,
    ],
    ["errored status", { __typename: "StatusContext", context: "ext", state: "ERROR" }, 26],
    [
      "running",
      {
        __typename: "CheckRun",
        workflowName: "fwai message channel",
        name: "tests",
        status: "IN_PROGRESS",
      },
      27,
    ],
    ["pending status", { __typename: "StatusContext", context: "ext", state: "PENDING" }, 27],
  ])("refuses when another check %s", (_name, entry, code) => {
    const t = setup();
    t.ciRun(head, "completed", "success");
    t.pr.statusCheckRollup = [entry];
    const result = t.run("5");
    expect(result.code).toBe(code);
    expect(result.calls).toEqual([]);
  });

  it("judges another check by its latest run", () => {
    const t = setup();
    t.ciRun(head, "completed", "success");
    t.pr.statusCheckRollup = [
      {
        __typename: "CheckRun",
        workflowName: "w",
        name: "tests",
        status: "COMPLETED",
        conclusion: "CANCELLED",
        startedAt: "2026-12-28T01:00:00Z",
      },
      {
        __typename: "CheckRun",
        workflowName: "w",
        name: "tests",
        status: "COMPLETED",
        conclusion: "SUCCESS",
        startedAt: "2026-12-28T02:00:00Z",
      },
    ];
    expect(t.run("5").code).toBe(0);
  });

  it.each([
    [
      "targets another branch",
      (t: ReturnType<typeof setup>) => (t.pr.baseRefName = "staging"),
      10,
      "only merges into main",
    ],
    ["is closed", (t: ReturnType<typeof setup>) => (t.pr.state = "CLOSED"), 11, "not open"],
    ["is merged", (t: ReturnType<typeof setup>) => (t.pr.state = "MERGED"), 11, "not open"],
    ["is a draft", (t: ReturnType<typeof setup>) => (t.pr.isDraft = true), 12, "draft"],
    [
      "has needs-human",
      (t: ReturnType<typeof setup>) => t.pr.labels.push({ name: "needs-human" }),
      13,
      "needs-human",
    ],
    [
      "lacks agent:approved",
      (t: ReturnType<typeof setup>) => (t.pr.labels = [{ name: "agent:review" }]),
      14,
      "agent:approved",
    ],
    [
      "conflicts",
      (t: ReturnType<typeof setup>) => (t.pr.mergeable = "CONFLICTING"),
      15,
      "conflicts with main",
    ],
    [
      "has unknown mergeability",
      (t: ReturnType<typeof setup>) => (t.pr.mergeable = "UNKNOWN"),
      16,
      "not computed",
    ],
  ])("refuses a PR that %s, even with fwai CI green", (_name, arrange, code, message) => {
    const t = setup();
    t.ciRun(head, "completed", "success");
    arrange(t);
    const result = t.run("5");
    expect(result.code).toBe(code);
    expect(result.stderr).toContain(message);
    expect(result.calls).toEqual([]);
  });

  it("reports a failed merge, such as a head that moved after the checks", () => {
    const t = setup();
    t.ciRun(head, "completed", "success");
    t.fail.push("pr merge");
    const result = t.run("5");
    expect(result.code).toBe(30);
    expect(commands(result.calls)).toEqual(["pr merge"]);
  });

  it("rejects bad arguments", () => {
    const t = setup();
    expect(t.run().code).toBe(2);
    expect(t.run("abc").code).toBe(2);
    expect(t.run("5", "--admin").code).toBe(2);
    expect(t.run("5", "--emergency").code).toBe(2);
    expect(t.run("5", "--emergency", "  ").code).toBe(2);
  });

  describe("--emergency", () => {
    it("still refuses without a passing fwai CI, and changes nothing", () => {
      for (const [arrange, code] of [
        [() => undefined, 20],
        [(t: ReturnType<typeof setup>) => t.ciRun(head, "in_progress", null), 22],
        [(t: ReturnType<typeof setup>) => t.ciRun(head, "completed", "failure"), 23],
      ] as const) {
        const t = setup();
        t.pr.labels = [];
        arrange(t);
        const result = t.run("5", "--emergency", "prod is down");
        expect(result.code).toBe(code);
        expect(result.calls).toEqual([]);
      }
    });

    it("still refuses a PR with needs-human", () => {
      const t = setup();
      t.ciRun(head, "completed", "success");
      t.pr.labels = [{ name: "needs-human" }];
      expect(t.run("5", "--emergency", "prod is down").code).toBe(13);
    });

    it("merges an unreviewed PR with green fwai CI, labels it, comments the reason and files a review issue", () => {
      const t = setup();
      t.ciRun(head, "completed", "success");
      t.pr.labels = [];
      const result = t.run("5", "--emergency", "prod is down");
      expect(result.stderr).toBe("");
      expect(result.code).toBe(0);
      expect(commands(result.calls)).toEqual([
        "pr merge",
        "label create",
        "pr edit",
        "issue create",
        "pr comment",
      ]);
      expect(result.calls[0]).toContain("--match-head-commit");
      expect(result.calls[2]).toEqual(["pr", "edit", "5", "-R", repo, "--add-label", "emergency"]);
      const comment = result.calls[4]!;
      expect(comment[comment.indexOf("--body") + 1]).toContain("Reason: prod is down");
      expect(comment[comment.indexOf("--body") + 1]).toContain("issues/999");
      const issue = result.calls[3]!;
      expect(issue[issue.indexOf("--title") + 1]).toBe(
        "Review the emergency merge of #5: feat: thing",
      );
      expect(issue[issue.indexOf("--body") + 1]).toContain("Reason given: prod is down");
      expect(issue).toContain("emergency");
      expect(result.stdout).toContain("issues/999");
    });

    it("leaves no trail when the merge itself fails", () => {
      const t = setup();
      t.ciRun(head, "completed", "success");
      t.pr.labels = [];
      t.fail.push("pr merge");
      const result = t.run("5", "--emergency", "prod is down");
      expect(result.code).toBe(30);
      expect(commands(result.calls)).toEqual(["pr merge"]);
    });

    it("finishes the rest of the trail and names what failed once merged", () => {
      const t = setup();
      t.ciRun(head, "completed", "success");
      t.pr.labels = [];
      t.fail.push("issue create");
      const result = t.run("5", "--emergency", "prod is down");
      expect(result.code).toBe(31);
      expect(result.stderr).toContain("the follow-up review issue");
      expect(commands(result.calls)).toEqual([
        "pr merge",
        "label create",
        "pr edit",
        "issue create",
        "pr comment",
      ]);
      const comment = result.calls[4]!;
      expect(comment[comment.indexOf("--body") + 1]).toContain("Follow-up review: not filed");
    });
  });

  describe("--check-merged", () => {
    const sha = "c".repeat(40);
    const pullsPath = `repos/${repo}/commits/${sha}/pulls?per_page=100`;

    it("passes when the commit's merged PR passed fwai CI on its last head", () => {
      const t = setup();
      t.ciRun(head, "completed", "success");
      t.api[pullsPath] = [
        {
          number: 5,
          merged_at: "2026-12-28T00:00:00Z",
          merge_commit_sha: sha,
          base: { ref: "main" },
          head: { sha: head },
        },
      ];
      const result = t.run("--check-merged", sha);
      expect(result.code).toBe(0);
      expect(result.stdout).toContain("#5 merged as");
    });

    it("fails when the merged PR's head had no passing fwai CI", () => {
      const t = setup();
      t.ciRun(oldHead, "completed", "success");
      t.ciRun(head, "completed", "failure");
      t.api[pullsPath] = [
        {
          number: 5,
          merged_at: "2026-12-28T00:00:00Z",
          merge_commit_sha: sha,
          base: { ref: "main" },
          head: { sha: head },
        },
      ];
      expect(t.run("--check-merged", sha).code).toBe(23);
    });

    it("fails when the commit came from no merged pull request", () => {
      const t = setup();
      t.api[pullsPath] = [
        {
          number: 6,
          merged_at: null,
          merge_commit_sha: null,
          base: { ref: "main" },
          head: { sha: head },
        },
      ];
      expect(t.run("--check-merged", sha).code).toBe(40);
    });

    it("exits 1, not a refusal, when GitHub cannot be read", () => {
      const result = setup().run("--check-merged", sha);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("could not read the pull requests of");
    });
  });
});
