// fwai: what the UI's publish and pull request checkout RPCs run (ws.ts), shared with the owner's
// agent's tools (`mcp/fwai/threadProjectTools/`) so both take one path.
import type {
  GitPreparePullRequestThreadInput,
  SourceControlPublishRepositoryInput,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as RepositoryIdentityResolver from "../../project/RepositoryIdentityResolver.ts";
import * as SourceControlRepositoryService from "../../sourceControl/SourceControlRepositoryService.ts";
import * as VcsStatusBroadcaster from "../../vcs/VcsStatusBroadcaster.ts";
import * as GitWorkflowService from "../GitWorkflowService.ts";
import { assertCheckoutIdle } from "../sharedCheckoutGuard.ts";

/** The checkout's Git status pushed to clients again, in the background and best effort. */
const refreshStatus = (cwd: string) =>
  VcsStatusBroadcaster.VcsStatusBroadcaster.pipe(
    Effect.flatMap((status) =>
      status
        .refreshStatus(cwd)
        .pipe(Effect.ignoreCause({ log: true }), Effect.forkDetach, Effect.asVoid),
    ),
  );

export const publishRepository = Effect.fn("FwaiGitActions.publishRepository")(function* (
  input: SourceControlPublishRepositoryInput,
) {
  const repositories = yield* SourceControlRepositoryService.SourceControlRepositoryService;
  const identities = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
  return yield* repositories.publishRepository(input).pipe(
    // A failed push still leaves the new remote added.
    Effect.ensuring(
      identities
        .resolve(input.cwd, { refresh: true })
        .pipe(Effect.andThen(refreshStatus(input.cwd))),
    ),
  );
});

/**
 * Checks out a pull request for a thread. With `threadId` the project's setup script runs in a
 * new or moved worktree, so only a person's client passes it: an agent's launch runs the script
 * itself, behind its access check.
 */
export const preparePullRequestThread = Effect.fn("FwaiGitActions.preparePullRequestThread")(
  function* (input: GitPreparePullRequestThreadInput) {
    if (input.mode === "local")
      yield* assertCheckoutIdle("GitWorkflowService.preparePullRequestThread", input.cwd);
    const git = yield* GitWorkflowService.GitWorkflowService;
    const prepared = yield* git.preparePullRequestThread(input);
    yield* refreshStatus(input.cwd);
    return prepared;
  },
);
