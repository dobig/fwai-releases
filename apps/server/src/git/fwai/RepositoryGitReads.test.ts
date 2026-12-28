// oxlint-disable effecttsgo/node-builtin-import -- builds real git repositories and worktrees on disk
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import {
  type ChangeRequest,
  SourceControlProviderError,
  SourceControlProviderKind,
} from "@t3tools/contracts";
import type { SourceControlProvider } from "@t3tools/source-control-core/server/SourceControlProvider";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { ChildProcessSpawner } from "effect/process";
import { expect } from "vite-plus/test";

import { pullRequestServiceTestLayer } from "../../../testkit/PullRequestFixtures.ts";
import * as ServerConfig from "../../config.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ProjectSetupScriptRunner from "../../project/ProjectSetupScriptRunner.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as SourceControlProviderRegistry from "../../sourceControl/SourceControlProviderRegistry.ts";
import * as TextGeneration from "../../textGeneration/TextGeneration.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import * as GitManager from "../GitManager.ts";

const ORIGIN_URL = "https://github.com/acme/widgets.git";

function git(cwd: string, ...args: string[]): string {
  const result = NodeChildProcess.spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout;
}

interface Worktree {
  readonly cwd: string;
  readonly branch: string;
}

/** Worktrees of one repository whose origin reads as GitHub but pushes to a local bare one. */
const makeRepository = (worktreeCount: number) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fwai-repository-reads-"));
      const repo = NodePath.join(root, "repo");
      const bare = NodePath.join(root, "remote.git");
      NodeFS.mkdirSync(repo);
      git(root, "init", "--bare", "--template=", bare);
      git(repo, "init", "--initial-branch=main", "--template=");
      git(repo, "config", "user.email", "test@example.com");
      git(repo, "config", "user.name", "Test User");
      git(repo, "config", "core.autocrlf", "false");
      git(repo, "config", "remote.origin.url", ORIGIN_URL);
      git(repo, "config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*");
      git(repo, "config", `url.${bare}.insteadOf`, ORIGIN_URL);
      NodeFS.writeFileSync(NodePath.join(repo, "README.md"), "hello\n");
      git(repo, "add", "README.md");
      git(repo, "commit", "-m", "Initial commit");
      git(repo, "push", "-u", "origin", "main");
      const worktrees = Array.from({ length: worktreeCount }, (_, index): Worktree => {
        const branch = `feature/w${index}`;
        const cwd = NodePath.join(root, `w${index}`);
        git(repo, "worktree", "add", "-b", branch, cwd);
        git(cwd, "push", "-u", "origin", branch);
        return { cwd, branch };
      });
      return { root, repo, worktrees };
    }),
    ({ root }) => Effect.sync(() => NodeFS.rmSync(root, { recursive: true, force: true })),
  );

type PullRequestState = ChangeRequest["state"];

/**
 * A GitHub that answers from what it is asked and the checkout's current origin, so a lookup
 * that acted on old git state gets a different answer than one that read git again.
 */
function makeHost(
  states: Map<string, PullRequestState> = new Map(),
  afterAnswer?: (cwd: string) => void,
) {
  const kind = SourceControlProviderKind.make("github");
  const unused = (operation: string) => () =>
    Effect.fail(
      new SourceControlProviderError({ provider: kind, operation, cwd: "", detail: "unused" }),
    );
  let listed = 0;
  const service: SourceControlProvider["Service"] = {
    kind,
    listChangeRequests: (input) =>
      Effect.sync(() => {
        listed += 1;
        const origin = git(input.cwd, "config", "--get", "remote.origin.url")
          .trim()
          .replace(/\.git$/u, "");
        const separator = input.headSelector.indexOf(":");
        const owner = separator < 0 ? undefined : input.headSelector.slice(0, separator);
        const headRefName = input.headSelector.slice(separator + 1);
        const number = 100 + (Number(/\d+$/u.exec(headRefName)?.[0] ?? 0) % 100);
        const state = states.get(headRefName) ?? "open";
        if (input.state !== "all" && input.state !== state) return [];
        const request: ChangeRequest = {
          provider: kind,
          number: owner === undefined ? number : number + 500,
          title: headRefName,
          url: `${origin}/pull/${owner === undefined ? number : number + 500}`,
          baseRefName: "main",
          headRefName,
          state,
          updatedAt: Option.none(),
          ...(state === "merged" ? { mergedAt: "2026-12-01T00:00:00Z" } : {}),
          ...(owner === undefined
            ? {}
            : {
                isCrossRepository: true,
                headRepositoryNameWithOwner: `${owner}/widgets`,
                headRepositoryOwnerLogin: owner,
              }),
        };
        afterAnswer?.(input.cwd);
        return [request];
      }),
    getChangeRequest: unused("getChangeRequest"),
    createChangeRequest: unused("createChangeRequest"),
    getRepositoryCloneUrls: unused("getRepositoryCloneUrls"),
    createRepository: unused("createRepository"),
    getDefaultBranch: unused("getDefaultBranch"),
    checkoutChangeRequest: unused("checkoutChangeRequest"),
  };
  return { service, listed: () => listed };
}

const textGeneration: TextGeneration.TextGeneration["Service"] = {
  generateTranscriptionPostProcessing: () => Effect.die("unused"),
  generateCommitMessage: () => Effect.die("unused"),
  generatePrContent: () => Effect.die("unused"),
  generateReviewGuide: () => Effect.die("unused"),
  generateThreadTitle: () => Effect.die("unused"),
  generateBranchName: () => Effect.die("unused"),
};

interface SpawnGate {
  readonly matches: (args: ReadonlyArray<string>) => boolean;
  readonly reached: Deferred.Deferred<void>;
  readonly release: Deferred.Deferred<void>;
}

/** A GitManager whose git processes are recorded, and optionally held after the first match. */
function makeManager(
  provider: SourceControlProvider["Service"],
  options: { readonly commands?: string[]; readonly gate?: SpawnGate } = {},
) {
  let gated = false;
  const layerSpawner = Layer.effect(
    ChildProcessSpawner.ChildProcessSpawner,
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      return ChildProcessSpawner.make((command) => {
        const args =
          command._tag === "StandardCommand" &&
          NodePath.parse(command.command).name.toLowerCase() === "git"
            ? command.args.map(String)
            : null;
        if (args !== null) options.commands?.push(args.join(" "));
        const gate = options.gate;
        if (args === null || gate === undefined || gated || !gate.matches(args)) {
          return spawner.spawn(command);
        }
        gated = true;
        return spawner
          .spawn(command)
          .pipe(
            Effect.tap((handle) =>
              handle.exitCode.pipe(
                Effect.andThen(Deferred.succeed(gate.reached, undefined)),
                Effect.andThen(Deferred.await(gate.release)),
              ),
            ),
          );
      });
    }),
  ).pipe(Layer.provide(NodeServices.layer));
  const layerVcsDriver = Layer.fresh(GitVcsDriver.layer).pipe(
    Layer.provide(layerSpawner),
    Layer.provideMerge(VcsProcess.layer),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "fwai-repository-reads-" })),
  );
  const layerRegistry = Layer.succeed(
    SourceControlProviderRegistry.SourceControlProviderRegistry,
    SourceControlProviderRegistry.SourceControlProviderRegistry.of({
      resolveLink: () => Effect.undefined,
      get: () => Effect.succeed(provider),
      resolveHandle: () => Effect.succeed({ provider, context: null }),
      resolve: () => Effect.succeed(provider),
      discover: Effect.succeed([]),
    }),
  );
  const layerProviderRegistry = Layer.effect(
    ProviderRegistry.ProviderRegistry,
    Effect.map(ProviderRegistry.ProviderRegistry, (empty) =>
      ProviderRegistry.ProviderRegistry.of({ ...empty, getProviders: Effect.succeed([]) }),
    ),
  ).pipe(Layer.provide(ProviderRegistry.layerEmpty));
  const layerManager = Layer.mergeAll(
    Layer.succeed(TextGeneration.TextGeneration, textGeneration),
    pullRequestServiceTestLayer(),
    layerProviderRegistry,
    Layer.succeed(ProjectSetupScriptRunner.ProjectSetupScriptRunner, {
      runForThread: () => Effect.succeed({ status: "no-script" as const }),
    }),
    ServerSettings.ServerSettingsService.layerTest(),
    layerRegistry,
  ).pipe(
    Layer.provideMerge(layerVcsDriver),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  const layerStores = Layer.merge(ProjectionStore.layer, ProjectStore.layer).pipe(
    Layer.provideMerge(SqlitePersistence.layerMemory),
  );
  return Effect.gen(function* () {
    const stores = yield* Layer.build(layerStores);
    return yield* GitManager.make.pipe(Effect.provide(layerManager), Effect.provideContext(stores));
  });
}

const SWEEP_CONCURRENCY = 8;

/** A settlement sweep's and a PR sync's lookups of every worktree's branch, as they make them. */
const sweepAndSync = (
  manager: GitManager.GitManager["Service"],
  worktrees: ReadonlyArray<Worktree>,
) =>
  Effect.forEach(
    [...worktrees, ...worktrees],
    ({ cwd, branch }) =>
      Effect.gen(function* () {
        const remembered = yield* manager.branchPullRequest(
          { cwd, branch },
          { confirmTerminal: false },
        );
        if (remembered !== null && remembered.state !== "open") {
          yield* manager.branchPullRequest({ cwd, branch }, { freshGitState: true });
        }
      }),
    { concurrency: SWEEP_CONCURRENCY, discard: true },
  );

/** What a server that has never looked at this repository answers. */
const coldLookup = (
  host: SourceControlProvider["Service"],
  worktree: Worktree,
  options: Parameters<GitManager.GitManager["Service"]["branchPullRequest"]>[1] = {
    freshGitState: true,
  },
) => Effect.flatMap(makeManager(host), (manager) => manager.branchPullRequest(worktree, options));

interface ChangeInput {
  readonly repo: string;
  readonly worktree: Worktree;
}

/** Points one worktree's branch at a fork through config only that worktree reads. */
const useOwnConfig = ({ repo, worktree }: ChangeInput) => {
  git(repo, "remote", "add", "fork", "https://github.com/forker/widgets.git");
  git(repo, "update-ref", `refs/remotes/fork/${worktree.branch}`, "HEAD");
  git(repo, "config", "extensions.worktreeConfig", "true");
  git(worktree.cwd, "config", "--worktree", `branch.${worktree.branch}.remote`, "fork");
};

const configReads = (commands: ReadonlyArray<string>) =>
  commands.filter((command) => command.startsWith("config ")).length;

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("RepositoryGitReads", (it) => {
  it.effect("reads a repository's config and remote URLs once however many worktrees it has", () =>
    Effect.gen(function* () {
      const reads = new Map<number, number>();
      for (const worktreeCount of [1, 10]) {
        const { worktrees } = yield* makeRepository(worktreeCount);
        const commands: string[] = [];
        const manager = yield* makeManager(makeHost().service, { commands });
        yield* sweepAndSync(manager, worktrees);
        reads.set(worktreeCount, configReads(commands));
      }
      // Each lookup still rereads the remote URL after its host answers, until one of them has
      // remembered it, so only the lookups running alongside the first one add a read.
      expect(reads.get(10)).toBeLessThanOrEqual(reads.get(1)! + SWEEP_CONCURRENCY - 1);
    }),
  );

  it.effect.each([
    {
      name: "a remote URL change",
      change: ({ repo }: ChangeInput) =>
        git(repo, "remote", "set-url", "origin", "https://github.com/acme/renamed.git"),
    },
    {
      name: "a switch to another upstream branch",
      change: ({ repo, worktree }: ChangeInput) => {
        git(repo, "update-ref", "refs/remotes/origin/feature/w7", "HEAD");
        git(worktree.cwd, "branch", "--set-upstream-to=origin/feature/w7");
      },
    },
    {
      name: "a fork remote",
      change: ({ repo, worktree }: ChangeInput) => {
        git(repo, "remote", "add", "fork", "https://github.com/forker/widgets.git");
        git(repo, "update-ref", `refs/remotes/fork/${worktree.branch}`, "HEAD");
        git(worktree.cwd, "branch", `--set-upstream-to=fork/${worktree.branch}`);
      },
    },
    { name: "a worktree's own config", change: (input: ChangeInput) => useOwnConfig(input) },
  ])("a fresh lookup in another worktree sees $name", ({ change }) =>
    Effect.gen(function* () {
      const { repo, worktrees } = yield* makeRepository(3);
      const host = makeHost();
      const manager = yield* makeManager(host.service);
      yield* sweepAndSync(manager, worktrees);
      const worktree = worktrees[1]!;
      const before = yield* manager.branchPullRequest(worktree, { freshGitState: true });

      change({ repo, worktree });
      const after = yield* manager.branchPullRequest(worktree, { freshGitState: true });

      expect(after).not.toEqual(before);
      expect(after).toEqual(yield* coldLookup(host.service, worktree));
      // The other worktrees still read the repository's own config.
      const other = worktrees[2]!;
      expect(yield* manager.branchPullRequest(other, { freshGitState: true })).toEqual(
        yield* coldLookup(host.service, other),
      );
    }),
  );

  it.effect("a worktree's own config is not answered from its siblings' remembered reads", () =>
    Effect.gen(function* () {
      const { repo, worktrees } = yield* makeRepository(3);
      const host = makeHost();
      const manager = yield* makeManager(host.service);
      yield* sweepAndSync(manager, worktrees);
      const worktree = worktrees[1]!;
      useOwnConfig({ repo, worktree });
      const remembered = { confirmTerminal: false };

      expect(yield* manager.branchPullRequest(worktree, remembered)).toEqual(
        yield* coldLookup(host.service, worktree, remembered),
      );
    }),
  );

  it.effect("a T3 git action in one worktree drops what its siblings remember", () =>
    Effect.gen(function* () {
      const { repo, worktrees } = yield* makeRepository(3);
      const host = makeHost();
      const manager = yield* makeManager(host.service);
      yield* sweepAndSync(manager, worktrees);
      git(repo, "remote", "set-url", "origin", "https://github.com/acme/renamed.git");
      yield* manager.invalidateStatus(worktrees[0]!.cwd);
      const remembered = { confirmTerminal: false };

      expect(yield* manager.branchPullRequest(worktrees[2]!, remembered)).toEqual(
        yield* coldLookup(host.service, worktrees[2]!, remembered),
      );
    }),
  );

  it.effect("a fresh lookup never takes a read that was requested before it began", () =>
    Effect.gen(function* () {
      const { repo, worktrees } = yield* makeRepository(2);
      const host = makeHost();
      const gate: SpawnGate = {
        matches: (args) => args[0] === "config" && args[2] === "--get-regexp",
        reached: yield* Deferred.make<void>(),
        release: yield* Deferred.make<void>(),
      };
      const manager = yield* makeManager(host.service, { gate });
      const inFlight = yield* Effect.forkChild(
        manager.branchPullRequest(worktrees[0]!, { confirmTerminal: false }),
      );
      yield* Deferred.await(gate.reached);
      git(repo, "remote", "set-url", "origin", "https://github.com/acme/renamed.git");

      const fresh = yield* manager.branchPullRequest(worktrees[1]!, { freshGitState: true });
      yield* Deferred.succeed(gate.release, undefined);
      yield* Fiber.join(inFlight);

      expect(fresh?.url).toBe("https://github.com/acme/renamed/pull/101");
      expect(fresh).toEqual(yield* coldLookup(host.service, worktrees[1]!));
    }),
  );

  it.effect.each([
    { name: "a fresh lookup", options: { freshGitState: true } },
    { name: "a remembered lookup", options: { confirmTerminal: false } },
  ])("$name rereads git after the host answers", ({ options }) =>
    Effect.gen(function* () {
      const { repo, worktrees } = yield* makeRepository(1);
      let renamed = false;
      const host = makeHost(new Map(), () => {
        if (renamed) return;
        renamed = true;
        git(repo, "remote", "set-url", "origin", "https://github.com/acme/renamed.git");
      });
      const manager = yield* makeManager(host.service);

      const result = yield* manager.branchPullRequest(worktrees[0]!, options);

      expect(result?.url).toBe("https://github.com/acme/renamed/pull/100");
      expect(host.listed()).toBe(2);
    }),
  );

  it.effect("worktrees of a repository whose config has an includeIf read it each", () =>
    Effect.gen(function* () {
      const { repo, worktrees } = yield* makeRepository(2);
      const worktree = worktrees[1]!;
      const fork = NodePath.join(repo, "..", "fork.gitconfig");
      NodeFS.writeFileSync(
        fork,
        `[remote "fork"]\n\turl = https://github.com/forker/widgets.git\n[branch "${worktree.branch}"]\n\tremote = fork\n`,
      );
      git(repo, "update-ref", `refs/remotes/fork/${worktree.branch}`, "HEAD");
      git(repo, "config", `includeIf.gitdir:${NodeFS.realpathSync(worktree.cwd)}/.path`, fork);
      git(repo, "config", `includeIf.onbranch:${worktree.branch}.path`, fork);
      const host = makeHost();
      const manager = yield* makeManager(host.service);
      const remembered = { confirmTerminal: false };
      yield* manager.branchPullRequest(worktrees[0]!, remembered);

      expect(yield* manager.branchPullRequest(worktree, remembered)).toEqual(
        yield* coldLookup(host.service, worktree, remembered),
      );
    }),
  );

  it.effect("a T3 git action through a linked path drops what a project subfolder remembers", () =>
    Effect.gen(function* () {
      const { repo, worktrees } = yield* makeRepository(1);
      const worktree = worktrees[0]!;
      NodeFS.mkdirSync(NodePath.join(worktree.cwd, "app"));
      const linked = NodePath.join(repo, "..", "linked-app");
      NodeFS.symlinkSync(NodePath.join(worktree.cwd, "app"), linked);
      const project = { cwd: linked, branch: worktree.branch };
      const host = makeHost();
      const manager = yield* makeManager(host.service);
      const remembered = { confirmTerminal: false };
      yield* manager.branchPullRequest(project, remembered);
      git(repo, "remote", "add", "fork", "https://github.com/forker/widgets.git");
      git(repo, "update-ref", `refs/remotes/fork/${worktree.branch}`, "HEAD");
      git(worktree.cwd, "branch", `--set-upstream-to=fork/${worktree.branch}`);
      yield* manager.invalidateStatus(linked);

      expect(yield* manager.branchPullRequest(project, remembered)).toEqual(
        yield* coldLookup(host.service, project, remembered),
      );
    }),
  );

  it.effect("a deleted branch is read as deleted by a fresh lookup from the project root", () =>
    Effect.gen(function* () {
      const { repo, worktrees } = yield* makeRepository(3);
      const host = makeHost();
      const manager = yield* makeManager(host.service);
      const fromRoot = { cwd: repo, branch: worktrees[1]!.branch };
      yield* sweepAndSync(manager, [...worktrees, fromRoot]);
      git(repo, "worktree", "remove", "--force", worktrees[1]!.cwd);
      git(repo, "branch", "-D", fromRoot.branch);
      git(repo, "update-ref", "-d", `refs/remotes/origin/${fromRoot.branch}`);

      expect(yield* manager.branchPullRequest(fromRoot, { freshGitState: true })).toEqual(
        yield* coldLookup(host.service, fromRoot),
      );
    }),
  );

  it.effect("a new commit makes a settled pull request's branch be checked again", () =>
    Effect.gen(function* () {
      const { worktrees } = yield* makeRepository(3);
      const worktree = worktrees[1]!;
      const host = makeHost(new Map([[worktree.branch, "merged"]]));
      const commands: string[] = [];
      const manager = yield* makeManager(host.service, { commands });
      yield* sweepAndSync(manager, worktrees);
      expect((yield* manager.branchPullRequest(worktree))?.state).toBe("merged");
      commands.length = 0;
      expect((yield* manager.branchPullRequest(worktree))?.state).toBe("merged");
      const confirmations = () => commands.filter((command) => command === "remote").length;
      expect(confirmations()).toBe(0);

      NodeFS.writeFileSync(NodePath.join(worktree.cwd, "work.txt"), "new work\n");
      git(worktree.cwd, "add", "work.txt");
      git(worktree.cwd, "commit", "-m", "New work");
      commands.length = 0;
      yield* manager.branchPullRequest(worktree);

      expect(confirmations()).toBe(1);
    }),
  );
});
