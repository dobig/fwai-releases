import * as Schema from "effect/Schema";

import {
  EnvironmentId,
  GitRefName,
  NonNegativeInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "../baseSchemas.ts";
import { PROVIDER_SEND_TURN_MAX_FILE_BYTES } from "../chatAttachment.ts";
import { ModelSelection } from "../modelSelection.ts";
import { OrchestratorMcpImportedMessage } from "../orchestratorMcp.ts";
import { ProviderInteractionMode, RuntimeMode } from "../providerPolicy.ts";

/**
 * Copying a thread to another environment of the same account: the source exports its
 * conversation and, optionally, a git bundle of its branch and uncommitted work; the client
 * carries both to the target, which imports them as an ordinary new thread. The source thread
 * is left as it was.
 */
export const THREAD_COPY_BUNDLE_ROUTE_PREFIX = "/api/fwai/thread-copy/bundle";

export const ThreadCopySource = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
});
export type ThreadCopySource = typeof ThreadCopySource.Type;

export const ThreadCopyExportInput = Schema.Struct({
  threadId: ThreadId,
  withCode: Schema.Boolean,
});
export type ThreadCopyExportInput = typeof ThreadCopyExportInput.Type;

const BundleRef = {
  /** Names the bundle's refs; packing and applying must agree on it. */
  bundleId: Schema.String.check(Schema.isPattern(/^[0-9a-f]{32}$/)),
  branch: Schema.NullOr(GitRefName),
  tip: TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
  snapshot: TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
  /** The source project's repository; the target imports the bundle only into the same one. */
  repositoryKey: Schema.NullOr(TrimmedNonEmptyString),
};

const ThreadCopyConversation = {
  title: TrimmedNonEmptyString.check(Schema.isMaxLength(512)),
  modelSelection: ModelSelection,
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
  messages: Schema.Array(OrchestratorMcpImportedMessage).check(Schema.isMaxLength(2_000)),
};

export const ThreadCopyExportResult = Schema.Struct({
  source: ThreadCopySource,
  ...ThreadCopyConversation,
  /** Present when code was asked for and the thread works in a git checkout. */
  bundle: Schema.optional(
    Schema.Struct({
      /** Relative to the source environment; signed, short-lived, owner sessions only. */
      downloadUrl: TrimmedNonEmptyString,
      sizeBytes: NonNegativeInt,
      ...BundleRef,
    }),
  ),
  /** Code was asked for, but the thread does not work in a git checkout: only the conversation. */
  codeSkipped: Schema.optional(Schema.Literal("not_a_repository")),
});
export type ThreadCopyExportResult = typeof ThreadCopyExportResult.Type;

/** A copy's own copy id; its retries reuse it and the import checks the upload against it. */
const CopyId = TrimmedNonEmptyString.check(Schema.isMaxLength(128));

/**
 * An upload slot for a copy's bundle on the target. The upload belongs to this session and copy
 * id, and only an import of that copy from this session can apply it.
 */
export const ThreadCopyPrepareUploadInput = Schema.Struct({
  copyId: CopyId,
  sizeBytes: NonNegativeInt.check(
    Schema.isGreaterThanOrEqualTo(1),
    Schema.isLessThanOrEqualTo(PROVIDER_SEND_TURN_MAX_FILE_BYTES),
  ),
});
export type ThreadCopyPrepareUploadInput = typeof ThreadCopyPrepareUploadInput.Type;

export const ThreadCopyImportInput = Schema.Struct({
  source: ThreadCopySource,
  /** New for every copy, so a retry lands on the same thread and a second copy on a new one. */
  copyId: CopyId,
  projectId: ProjectId,
  ...ThreadCopyConversation,
  /** The bundle, uploaded to this environment through this copy's own upload slot. */
  bundle: Schema.optional(
    Schema.Struct({
      attachmentId: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
      ...BundleRef,
    }),
  ),
});
export type ThreadCopyImportInput = typeof ThreadCopyImportInput.Type;

export const ThreadCopyImportResult = Schema.Struct({ threadId: ThreadId });
export type ThreadCopyImportResult = typeof ThreadCopyImportResult.Type;

export const ThreadCopyErrorReason = Schema.Literals([
  "not_found",
  "not_owner",
  /** The bundle's repository is not the target project's. */
  "project_mismatch",
  "bundle_too_large",
  /** The source's code changes could not be bundled (e.g. unpushed Git LFS files, dirty submodules). */
  "bundle_pack_failed",
  /** The bundle could not be applied; the new worktree and branch were rolled back. */
  "bundle_apply_failed",
  /** A copied message has no valid timestamp; nothing was created. */
  "invalid_conversation",
  "failed",
]);
export type ThreadCopyErrorReason = typeof ThreadCopyErrorReason.Type;

const THREAD_COPY_MESSAGES: Record<ThreadCopyErrorReason, string> = {
  not_found: "The thread or project no longer exists.",
  not_owner: "Only the environment's owner can copy threads.",
  project_mismatch: "The target project is not a checkout of the same repository.",
  bundle_too_large: "The code changes are too large to copy.",
  bundle_pack_failed: "The code changes could not be bundled on this environment.",
  bundle_apply_failed: "The code changes could not be applied there.",
  invalid_conversation: "The copied conversation is not valid.",
  failed: "The thread could not be copied.",
};

/** The message comes from the reason alone; the server logs the underlying cause. */
export class ThreadCopyError extends Schema.TaggedError<ThreadCopyError>()("ThreadCopyError", {
  reason: ThreadCopyErrorReason,
}) {
  override get message(): string {
    return THREAD_COPY_MESSAGES[this.reason];
  }
}

export const isThreadCopyError = Schema.is(ThreadCopyError);

/** Errors after which copying only the conversation can still succeed. */
export const threadCopyCanRetryWithoutCode = (reason: ThreadCopyErrorReason): boolean =>
  reason === "bundle_too_large" || reason === "project_mismatch" || reason === "bundle_pack_failed";
