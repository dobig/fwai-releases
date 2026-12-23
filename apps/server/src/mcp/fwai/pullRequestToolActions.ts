// fwai: the PR tool actions fwai adds (viewed files, comment edits, reactions, branch and
// workflow actions). Upstream's handlers call these through one marked line each; they only map
// arguments onto PullRequestService, the service the PR panel uses.
import type {
  FwaiForgeReadReaction,
  PullRequestReaction,
  PullRequestRef,
} from "@t3tools/contracts";
import {
  FwaiPullRequestRespondFields,
  FwaiPullRequestReviewFields,
  FwaiPullRequestReviewVerdict,
  FwaiPullRequestUpdateFields,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { ResolvedTarget } from "../../pullRequest/pullRequestTarget.ts";
import type * as PullRequestService from "../../pullRequest/PullRequestService.ts";
import {
  PullRequestForgeError,
  PullRequestNothingToDoError,
  type ThreadPullRequestInput,
} from "../toolkits/pullRequests/tools.ts";

const UpdateFields = Schema.Struct(FwaiPullRequestUpdateFields);
const RespondFields = Schema.Struct(FwaiPullRequestRespondFields);
const ReviewFields = Schema.Struct({
  ...FwaiPullRequestReviewFields,
  verdict: FwaiPullRequestReviewVerdict,
});

type RespondInput = ThreadPullRequestInput &
  typeof RespondFields.Type & {
    readonly reviewThreadId?: string | undefined;
    readonly body?: string | undefined;
    readonly resolved?: boolean | undefined;
  };

type ReviewInput = ThreadPullRequestInput &
  typeof ReviewFields.Type & {
    readonly expectedHeadSha?: string | undefined;
    readonly body?: string | undefined;
    readonly comments?: ReadonlyArray<unknown> | undefined;
  };

/** Whether `pull_request_respond` was asked for an edit or a reaction, which fwai handles. */
export const responds = (input: typeof RespondFields.Type) =>
  input.editCommentId !== undefined ||
  input.editCommentKind !== undefined ||
  input.reaction !== undefined;

/** Only when there are any, so a read without reactions costs no tokens. */
export const readReactions = (
  reactions: ReadonlyArray<PullRequestReaction> | undefined,
): { readonly reactions?: ReadonlyArray<FwaiForgeReadReaction> } =>
  reactions === undefined || reactions.length === 0
    ? {}
    : {
        reactions: reactions.map((reaction) => ({
          content: reaction.content,
          count: reaction.count,
          mine: reaction.viewerHasReacted,
        })),
      };

/** A review thread's comment by id, so it can be edited or reacted to. */
export const readCommentExtras = (comment: {
  readonly id: string;
  readonly reactions?: ReadonlyArray<PullRequestReaction> | undefined;
}) => ({ id: comment.id, ...readReactions(comment.reactions) });

export interface PullRequestToolDeps<E, R> {
  readonly pullRequests: PullRequestService.PullRequestService["Service"];
  readonly locate: (
    input: ThreadPullRequestInput,
  ) => Effect.Effect<{ readonly target: ResolvedTarget; readonly ref: PullRequestRef }, E, R>;
  readonly identityOf: (target: ResolvedTarget) => {
    readonly host: string;
    readonly repository: string;
    readonly number: number;
    readonly url: string;
  };
  readonly forgeFailure: (error: { readonly message: string }) => PullRequestForgeError;
}

export const make = <E, R>({
  pullRequests,
  locate,
  identityOf,
  forgeFailure,
}: PullRequestToolDeps<E, R>) => {
  /** A later write failed after an earlier one landed: retrying the whole call would repeat it. */
  const afterDone =
    (done: ReadonlyArray<string>, failed: string, retry: string) =>
    (error: { readonly message: string }) => {
      if (done.length === 0) return forgeFailure(error);
      const { reason } = forgeFailure(error);
      return new PullRequestForgeError({
        detail: `${done.join(" and ")}, but ${failed} failed: ${error.message} Retry with only ${retry}.`,
        ...(reason === undefined ? {} : { reason }),
        cause: error,
      });
    };

  /** After upstream's own edits, so closing and deleting the branch in one call runs in order. */
  const update = Effect.fn("FwaiPullRequestTools.update")(function* (
    ref: PullRequestRef,
    input: typeof UpdateFields.Type,
  ) {
    if (input.action === undefined) return;
    yield* pullRequests
      .runAction({
        ...ref,
        action: input.action,
        ...(input.action === "update-branch" && input.updateMethod !== undefined
          ? { updateMethod: input.updateMethod }
          : {}),
      })
      .pipe(Effect.mapError(forgeFailure));
  });

  const respond = Effect.fn("FwaiPullRequestTools.respond")(function* (input: RespondInput) {
    if (input.editCommentKind !== undefined && input.editCommentId === undefined) {
      return yield* new PullRequestNothingToDoError({
        detail: "editCommentKind needs editCommentId.",
      });
    }
    if (input.editCommentId !== undefined && input.body === undefined) {
      return yield* new PullRequestNothingToDoError({
        detail: "editCommentId needs body: the comment's new text.",
      });
    }
    if (input.reviewThreadId === undefined && input.resolved !== undefined) {
      return yield* new PullRequestNothingToDoError({ detail: "resolved needs reviewThreadId." });
    }
    const { target, ref } = yield* locate(input);
    const done: Array<string> = [];
    const reviewThreadId = input.reviewThreadId;
    if (input.body !== undefined) {
      if (input.editCommentId === undefined) {
        yield* (
          reviewThreadId === undefined
            ? pullRequests.comment({ ...ref, body: input.body })
            : pullRequests.replyToThread({ ...ref, threadId: reviewThreadId, body: input.body })
        ).pipe(Effect.mapError(forgeFailure));
        done.push("The reply was posted");
      } else {
        yield* pullRequests
          .updateComment({
            ...ref,
            commentId: input.editCommentId,
            kind:
              input.editCommentKind ??
              (reviewThreadId === undefined ? "issue-comment" : "review-comment"),
            body: input.body,
          })
          .pipe(Effect.mapError(forgeFailure));
        done.push("The comment was rewritten");
      }
    }
    const reaction = input.reaction;
    if (reaction !== undefined) {
      yield* pullRequests
        .setReaction({
          ...ref,
          ...(reaction.commentId === undefined ? {} : { subjectId: reaction.commentId }),
          content: reaction.content,
          reacted: reaction.remove !== true,
        })
        .pipe(Effect.mapError(afterDone(done, "the reaction", "reaction or resolved")));
      done.push("the reaction was set");
    }
    if (reviewThreadId !== undefined && input.resolved !== undefined) {
      yield* pullRequests
        .setThreadResolution({ ...ref, threadId: reviewThreadId, resolved: input.resolved })
        .pipe(Effect.mapError(afterDone(done, "setting resolved", "reviewThreadId and resolved")));
    }
    return {
      ...identityOf(target),
      replied: input.body !== undefined && input.editCommentId === undefined,
      resolved: input.resolved ?? null,
      ...(input.editCommentId === undefined ? {} : { edited: true }),
      ...(reaction === undefined
        ? {}
        : { reaction: reaction.remove === true ? ("removed" as const) : ("added" as const) }),
    };
  });

  /** Viewed files are the reviewer's own marks on the host, not part of a submitted review. */
  const review = Effect.fn("FwaiPullRequestTools.review")(function* (input: ReviewInput) {
    if (input.verdict !== undefined) {
      return yield* new PullRequestNothingToDoError({
        detail: "Mark viewedFiles in a call without verdict, then submit the review.",
      });
    }
    if (
      input.body !== undefined ||
      input.comments !== undefined ||
      input.expectedHeadSha !== undefined
    ) {
      return yield* new PullRequestNothingToDoError({
        detail:
          "Nothing was submitted: body, comments and expectedHeadSha need verdict. Pass verdict to submit the review.",
      });
    }
    const files = Object.entries(input.viewedFiles ?? {}).map(([path, viewed]) => ({
      path,
      viewed,
    }));
    const { target, ref } = yield* locate(input);
    if (files.length > 0) {
      yield* pullRequests.setFilesViewed({ ...ref, files }).pipe(Effect.mapError(forgeFailure));
    }
    const viewed = yield* pullRequests.filesViewed(ref).pipe(Effect.mapError(forgeFailure));
    return {
      ...identityOf(target),
      viewedFiles: { files: viewed.files, truncated: viewed.truncated },
    };
  });

  return { update, respond, review };
};
