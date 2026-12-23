// fwai: what fwai adds to upstream's PR and issue MCP tools, as field bundles each spread with one
// marked line into the tool's own schema.
import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "../baseSchemas.ts";
import {
  PullRequestFileViewed,
  PullRequestReactionContent,
  PullRequestReviewVerdict,
  PullRequestUpdateMethod,
} from "../pullRequest.ts";

/** An emoji reaction to add or take back. */
export const FwaiForgeReactionChange = Schema.Struct({
  content: PullRequestReactionContent,
  commentId: Schema.optional(
    TrimmedNonEmptyString.annotate({ description: "A comment's id. Omit to react to the item." }),
  ),
  remove: Schema.optional(
    Schema.Boolean.annotate({ description: "true takes your reaction back." }),
  ),
});
export type FwaiForgeReactionChange = typeof FwaiForgeReactionChange.Type;

/** A reaction as a read reports it. */
export const FwaiForgeReadReaction = Schema.Struct({
  content: PullRequestReactionContent,
  count: Schema.Int,
  mine: Schema.Boolean,
});
export type FwaiForgeReadReaction = typeof FwaiForgeReadReaction.Type;

/** Spread into a read result or one of its comments: present only when there are reactions. */
export const FwaiForgeReadReactionsFields = {
  reactions: Schema.optional(Schema.Array(FwaiForgeReadReaction)),
} as const;

/** Spread into `pull_request_read`'s comments, so a review thread's comment can be named. */
export const FwaiPullRequestReadCommentFields = {
  id: Schema.optional(Schema.String),
  ...FwaiForgeReadReactionsFields,
} as const;

/** `pull_request_review` without a verdict: the files viewed on the host. */
export const FwaiPullRequestReviewVerdict = Schema.optional(PullRequestReviewVerdict);

const FWAI_MAX_VIEWED_FILES = 500;
const FWAI_MAX_VIEWED_FILE_PATH_LENGTH = 4096;

export const FwaiPullRequestReviewFields = {
  viewedFiles: Schema.optional(
    // A filter on the key schema would drop a bad path silently; this refuses the call.
    Schema.Record(Schema.String, Schema.Boolean)
      .check(
        Schema.isMaxProperties(FWAI_MAX_VIEWED_FILES),
        Schema.makeFilter((files) =>
          Object.keys(files).every(
            (path) => path.length > 0 && path.length <= FWAI_MAX_VIEWED_FILE_PATH_LENGTH,
          )
            ? true
            : `Each viewedFiles path is 1 to ${FWAI_MAX_VIEWED_FILE_PATH_LENGTH} characters.`,
        ),
      )
      .annotate({
        description:
          "File path → true (mark viewed) or false (unmark). Without verdict only; omit both to read.",
      }),
  ),
} as const;

export const FwaiPullRequestReviewResultFields = {
  viewedFiles: Schema.optional(
    Schema.Struct({
      files: Schema.Array(PullRequestFileViewed).annotate({
        description: "A file not listed is unviewed. dismissed: viewed, then changed.",
      }),
      truncated: Schema.Boolean,
    }),
  ),
} as const;

export const FwaiPullRequestUpdateAction = Schema.Literals([
  "delete-branch",
  "update-branch",
  "disable-auto-merge",
  "revert",
  "approve-workflows",
]);
export type FwaiPullRequestUpdateAction = typeof FwaiPullRequestUpdateAction.Type;

export const FwaiPullRequestUpdateFields = {
  action: Schema.optional(
    FwaiPullRequestUpdateAction.annotate({
      description:
        "delete-branch: its head branch, once merged or closed. update-branch: bring in the base branch. disable-auto-merge: undo pull_request_merge auto. revert: open a new PR that reverts this merged one (find it with pull_request_list). approve-workflows: let workflow runs waiting for approval start.",
    }),
  ),
  updateMethod: Schema.optional(
    PullRequestUpdateMethod.annotate({ description: "For update-branch. Default: merge." }),
  ),
} as const;

export const FwaiPullRequestRespondFields = {
  editCommentId: Schema.optional(
    TrimmedNonEmptyString.annotate({
      description: "Rewrite this comment of yours with body instead of posting a new one.",
    }),
  ),
  editCommentKind: Schema.optional(
    Schema.Literals(["issue-comment", "review-comment"]).annotate({
      description:
        "The comment's kind in pull_request_read. Default: review-comment with reviewThreadId, else issue-comment.",
    }),
  ),
  reaction: Schema.optional(FwaiForgeReactionChange),
} as const;

export const FwaiPullRequestRespondResultFields = {
  edited: Schema.optional(Schema.Boolean),
  reaction: Schema.optional(Schema.Literals(["added", "removed"])),
} as const;

/** `fwai_issue_update`: the fields it changes; at least one is required. */
export const FwaiIssueEditFields = {
  title: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(1024))),
  body: Schema.optional(Schema.String.check(Schema.isMaxLength(65_536))),
  labels: Schema.optional(
    Schema.Array(TrimmedNonEmptyString)
      .check(Schema.isMaxLength(50))
      .annotate({ description: "The whole set; read_issue shows the current one." }),
  ),
  assignees: Schema.optional(
    Schema.Array(TrimmedNonEmptyString)
      .check(Schema.isMaxLength(25))
      .annotate({ description: "The whole set; read_issue shows the current one." }),
  ),
} as const;

/** `comment_on_issue` with only a reaction posts no comment. */
export const FwaiIssueCommentBody = Schema.optional(
  Schema.String.check(Schema.isNonEmpty()).check(Schema.isMaxLength(65_536)),
);

export const FwaiIssueCommentFields = {
  reaction: Schema.optional(FwaiForgeReactionChange),
} as const;
