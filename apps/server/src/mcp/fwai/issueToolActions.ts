// fwai: the issue tool actions fwai adds (field edits through `fwai_issue_update`, reactions through
// `comment_on_issue`). Both tools call these; they only map arguments onto IssueService, the
// service the issue panel uses.
import {
  FwaiIssueCommentFields,
  FwaiIssueEditFields,
  IssueOperationError,
  type IssueCommentAudience,
  type IssueRef,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type * as IssueService from "../../issue/IssueService.ts";
import type { IssueTargetInput } from "../toolkits/issues/tools.ts";

const EditFields = Schema.Struct(FwaiIssueEditFields);
const CommentFields = Schema.Struct(FwaiIssueCommentFields);

type UpdateInput = IssueTargetInput & typeof EditFields.Type;

type CommentInput = IssueTargetInput &
  typeof CommentFields.Type & {
    readonly body?: string | undefined;
    readonly audience?: IssueCommentAudience | undefined;
  };

const isIssueOperationError = Schema.is(IssueOperationError);

const edits = (input: typeof EditFields.Type) =>
  input.title !== undefined ||
  input.body !== undefined ||
  input.labels !== undefined ||
  input.assignees !== undefined;

export interface IssueToolDeps<T, A, E, R> {
  readonly issues: IssueService.IssueService["Service"];
  readonly resolveTarget: (input: IssueTargetInput) => Effect.Effect<T, E, R>;
  readonly refOf: (target: T) => IssueRef;
  readonly identityOf: (target: T) => A;
}

/** A later write failed after an earlier one landed: retrying the whole call would repeat it. */
const afterDone =
  (operation: string, done: string | undefined, retry: string) =>
  <F extends { readonly message: string }>(error: F) => {
    if (done === undefined) return error;
    const failed = isIssueOperationError(error) ? error : undefined;
    return new IssueOperationError({
      operation,
      detail: `${done}, but this failed: ${failed?.detail ?? error.message} Retry with only ${retry}.`,
      ...(failed?.reason === undefined ? {} : { reason: failed.reason }),
      ...(failed?.retryAt === undefined ? {} : { retryAt: failed.retryAt }),
      cause: error,
    });
  };

export const make = <T, A, E, R>({
  issues,
  resolveTarget,
  refOf,
  identityOf,
}: IssueToolDeps<T, A, E, R>) => {
  const update = Effect.fn("FwaiIssueTools.update")(function* (input: UpdateInput) {
    if (!edits(input)) {
      return yield* new IssueOperationError({
        operation: "update",
        detail: "Pass title, body, labels or assignees.",
      });
    }
    const target = yield* resolveTarget(input);
    yield* issues.update({
      ...refOf(target),
      ...(input.title === undefined ? {} : { title: input.title }),
      ...(input.body === undefined ? {} : { body: input.body }),
      ...(input.labels === undefined ? {} : { labels: input.labels }),
      ...(input.assignees === undefined ? {} : { assignees: input.assignees }),
    });
    return identityOf(target);
  });

  const comment = Effect.fn("FwaiIssueTools.comment")(function* (input: CommentInput) {
    if (input.body === undefined && input.reaction === undefined) {
      return yield* new IssueOperationError({
        operation: "comment",
        detail: "Pass body, reaction, or both.",
      });
    }
    const target = yield* resolveTarget(input);
    const ref = refOf(target);
    if (input.body !== undefined) {
      yield* issues.comment({ ...ref, body: input.body, audience: input.audience });
    }
    const reaction = input.reaction;
    if (reaction !== undefined) {
      yield* issues
        .react({
          ...ref,
          ...(reaction.commentId === undefined ? {} : { subjectId: reaction.commentId }),
          content: reaction.content,
          reacted: reaction.remove !== true,
        })
        .pipe(
          Effect.mapError(
            afterDone(
              "react",
              input.body === undefined ? undefined : "The comment was posted",
              "reaction",
            ),
          ),
        );
    }
    return identityOf(target);
  });

  return { update, comment };
};
