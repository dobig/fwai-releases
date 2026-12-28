// fwai: git reads that belong to a whole repository (its remotes, remote URLs, branch config and
// refs), shared by every worktree of it instead of read again in each one.
import { trimAsciiWhitespace } from "@t3tools/contracts";
import { resolveRepositoryScope } from "@t3tools/shared/fwaiRepositoryScope";
import * as Context from "effect/Context";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import { ChildProcessSpawner } from "effect/process";

import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";

const CAPACITY = 2_048;
// As old as the local status reads GitManager already hands to the PR lookups that follow it.
const RECENT_READ_MS = 5_000;
// The read local status makes for its hosting provider, so PR lookups and status share it.
const HOSTING_CONFIG_REGEXP = "^(branch\\..*\\.remote|remote\\..*\\.url)$";
const HOSTING_CONFIG_KEY = new RegExp(HOSTING_CONFIG_REGEXP, "u");
const REMOTE_URL_KEY = /^remote\..*\.url$/u;
const BRANCH_REF_FORMAT =
  "--format=%(refname)%00%(upstream:short)%00%(upstream:remotename)%00%(upstream:remoteref)%00%(objectname)";

type Driver = GitVcsDriver.GitVcsDriver["Service"];
type ExecuteInput = Parameters<Driver["execute"]>[0];

interface SharedRead {
  readonly seq: number;
  readonly epoch: number;
  readonly requestedAtMs: number;
  readonly deferred: Deferred.Deferred<unknown, unknown>;
}

interface LookupStart {
  readonly seq: number;
  readonly acceptsRecent: boolean;
  firstReadAtMs?: number;
}

function remember<K, V>(map: Map<K, V>, key: K, value: V) {
  map.delete(key);
  if (map.size >= CAPACITY) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

const sameArgs = (args: ReadonlyArray<string>, expected: ReadonlyArray<string>) =>
  args.length === expected.length && args.every((arg, index) => arg === expected[index]);

const output = (stdout: string): GitVcsDriver.ExecuteGitResult => ({
  exitCode: ChildProcessSpawner.ExitCode(0),
  stdout,
  stderr: "",
  stdoutTruncated: false,
  stderrTruncated: false,
});

// Set by GitManager's fresh lookups (`freshGitState`), which read git only after they start.
const FreshLookup = Context.Reference<boolean>("t3/git/fwai/RepositoryGitReads/FreshLookup", {
  defaultValue: () => false,
});
export const fresh = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.provideService(effect, FreshLookup, true);

/**
 * A lookup shares reads requested after it began (`begin`), or just before when it accepts
 * remembered state; once it has asked the host it runs git itself, as upstream rereads then.
 * `includeIf` in global, system or included config is not seen (see `resolveRepositoryScope`).
 */
export const make = Effect.fnUntraced(function* <
  L extends { readonly open: boolean; readonly queriedProvider: boolean },
>(lookupReads: Context.Reference<L | null>) {
  const gitCore = yield* GitVcsDriver.GitVcsDriver;
  const forkScope = yield* Effect.scope;
  const services = yield* Effect.context<FileSystem.FileSystem>();
  const fileSystem = yield* FileSystem.FileSystem;
  let sequence = 0;
  const startedAt = new WeakMap<object, LookupStart>();
  const epochs = new Map<string, number>();
  const reads = new Map<string, SharedRead>();

  // Canonical like GitManager's cache keys, so `invalidate(cwd)` reaches what `stateKey` keyed.
  const checkoutScope = (cwd: string) =>
    fileSystem.realPath(cwd).pipe(
      Effect.orElseSucceed(() => cwd),
      Effect.map((path) => `cwd\u0000${path}`),
    );
  const scopeOf = (cwd: string) =>
    resolveRepositoryScope(cwd).pipe(
      Effect.provideContext(services),
      Effect.orElseSucceed(() => null),
      Effect.flatMap((repository) =>
        repository === null ? checkoutScope(cwd) : Effect.succeed(`repo\u0000${repository.key}`),
      ),
    );
  const epochOf = (scope: string) => epochs.get(scope) ?? 0;
  // Upstream rereads git once the host has answered, so from then on a lookup shares nothing.
  const afterProvider = Effect.gen(function* () {
    const lookup = yield* lookupReads;
    return lookup?.open === true && lookup.queriedProvider;
  });

  // Untraced: it runs for every repository-level read of every lookup; the git read has the span.
  const share = Effect.fnUntraced(function* <A, E, R>(
    cwd: string,
    kind: string,
    read: Effect.Effect<A, E, R>,
  ) {
    if (yield* afterProvider) return yield* read;
    const lookup = yield* lookupReads;
    const start = lookup?.open ? startedAt.get(lookup) : undefined;
    const acceptsRecent = start?.acceptsRecent === true && !(yield* FreshLookup);
    const repository = yield* scopeOf(cwd);
    const key = `${repository}\u0000${kind}`;
    const now = yield* Clock.currentTimeMillis;
    const { started, entry } = yield* Effect.sync(() => {
      const epoch = epochOf(repository);
      const current = reads.get(key);
      if (start !== undefined && acceptsRecent) start.firstReadAtMs ??= now;
      if (
        current !== undefined &&
        current.epoch === epoch &&
        start !== undefined &&
        (current.seq > start.seq ||
          (acceptsRecent &&
            start.firstReadAtMs !== undefined &&
            current.requestedAtMs >= start.firstReadAtMs - RECENT_READ_MS))
      ) {
        return { started: false, entry: current };
      }
      const next: SharedRead = {
        seq: ++sequence,
        epoch,
        requestedAtMs: now,
        deferred: Deferred.makeUnsafe(),
      };
      remember(reads, key, next);
      return { started: true, entry: next };
    });
    const deferred = entry.deferred as Deferred.Deferred<A, E>;
    if (started) {
      // Forked so that a caller that gives up does not interrupt the others waiting on it.
      yield* read.pipe(
        Effect.onExit((exit) =>
          Effect.suspend(() => {
            if (Exit.isFailure(exit) && reads.get(key) === entry) reads.delete(key);
            return Deferred.done(deferred, exit);
          }),
        ),
        Effect.forkIn(forkScope),
      );
    }
    return yield* Deferred.await(deferred);
  });

  const hostingConfigRead = (input: ExecuteInput) =>
    share(
      input.cwd,
      "hostingConfig",
      gitCore.execute({
        ...input,
        args: ["config", "-z", "--get-regexp", HOSTING_CONFIG_REGEXP],
        allowNonZeroExit: true,
      }),
    );
  const hostingConfig = (input: ExecuteInput) =>
    hostingConfigRead(input).pipe(
      Effect.map((result) => {
        // Exit 1 means no key matched; anything else falls back to the caller's own read.
        if (result.exitCode > 1 || result.stdoutTruncated) return null;
        const values = new Map<string, string[]>();
        for (const entry of result.stdout.split("\0").slice(0, -1)) {
          const [key = "", value = ""] = entry.split(/\n([^]*)/u, 2);
          const list = values.get(key);
          if (list === undefined) values.set(key, [value]);
          else list.push(value);
        }
        return values;
      }),
      Effect.orElseSucceed(() => null),
    );

  const branchRef = (input: ExecuteInput, ref: string) =>
    share(
      input.cwd,
      "branchRefs",
      gitCore.execute({ ...input, args: ["for-each-ref", BRANCH_REF_FORMAT, "refs/heads/"] }),
    ).pipe(
      Effect.map((result) => (result.stdoutTruncated ? null : result.stdout)),
      Effect.orElseSucceed(() => null),
      Effect.flatMap((stdout) =>
        stdout === null
          ? gitCore.execute(input)
          : Effect.succeed(
              // A pattern matches its ref and the refs below it, as for-each-ref does.
              output(
                stdout
                  .split("\n")
                  .filter((line) => {
                    const name = line.split("\u0000", 1)[0] ?? "";
                    return name === ref || name.startsWith(`${ref}/`);
                  })
                  .map((line) => `${line}\n`)
                  .join(""),
              ),
            ),
      ),
    );

  const execute: Driver["execute"] = Effect.fnUntraced(function* (input) {
    const { args, cwd } = input;
    if (yield* afterProvider) return yield* gitCore.execute(input);
    if (sameArgs(args, ["remote"])) return yield* share(cwd, "remotes", gitCore.execute(input));
    if (sameArgs(args, ["config", "-z", "--get-regexp", HOSTING_CONFIG_REGEXP])) {
      return yield* hostingConfigRead(input);
    }
    const [command, first, second, third, ...rest] = args;
    if (
      command === "config" &&
      first === "-z" &&
      second === "--get-all" &&
      third !== undefined &&
      REMOTE_URL_KEY.test(third) &&
      rest.length === 0
    ) {
      const values = yield* hostingConfig(input);
      if (values === null) return yield* gitCore.execute(input);
      return output((values.get(third) ?? []).map((url) => `${url}\0`).join(""));
    }
    if (
      command === "for-each-ref" &&
      first === BRANCH_REF_FORMAT &&
      second?.startsWith("refs/heads/") &&
      third === undefined
    ) {
      return yield* branchRef(input, second);
    }
    return yield* gitCore.execute(input);
  });

  const readConfigValue: Driver["readConfigValue"] = (cwd, key) =>
    Effect.flatMap(afterProvider, (reread) =>
      !reread && HOSTING_CONFIG_KEY.test(key)
        ? hostingConfig({ operation: "GitManager.readHostingConfig", cwd, args: [] }).pipe(
            Effect.flatMap((values) => {
              if (values === null) return gitCore.readConfigValue(cwd, key);
              // `git config --get` answers with the last value.
              const value = trimAsciiWhitespace(values.get(key)?.at(-1) ?? "");
              return Effect.succeed(value.length > 0 ? value : null);
            }),
          )
        : gitCore.readConfigValue(cwd, key),
    );

  const resolveDefaultBranchName: Driver["resolveDefaultBranchName"] = (cwd, remoteName) =>
    share(
      cwd,
      `defaultBranch\u0000${remoteName}`,
      gitCore.resolveDefaultBranchName(cwd, remoteName),
    );

  const forgetScope = (map: Map<string, unknown>, scope: string) => {
    const prefix = `${scope}\u0000`;
    for (const key of map.keys()) if (key.startsWith(prefix)) map.delete(key);
  };

  return {
    git: { ...gitCore, execute, readConfigValue, resolveDefaultBranchName } satisfies Driver,
    /** Marks a lookup's start; reads requested from then on may answer it. */
    begin: (lookup: object, acceptsRecent: boolean) => {
      startedAt.set(lookup, { seq: ++sequence, acceptsRecent });
    },
    /** Drops the repository's shared reads and its entries in `remembered` (`stateKey` keys). */
    invalidate: (cwd: string, remembered: Map<string, unknown>) =>
      scopeOf(cwd).pipe(
        Effect.map((scope) => {
          remember(epochs, scope, epochOf(scope) + 1);
          forgetScope(reads, scope);
          forgetScope(remembered, scope);
        }),
      ),
    /** The key a remembered repository-level read is kept under. */
    stateKey: (cwd: string, key: string) =>
      scopeOf(cwd).pipe(Effect.map((scope) => `${scope}\u0000${epochOf(scope)}\u0000${key}`)),
  };
});
