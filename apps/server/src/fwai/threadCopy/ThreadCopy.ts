import {
  type AttachmentCreateUploadUrlResult,
  type AuthAccountPrincipal,
  type AuthSessionId,
  OrchestratorMcpImportedMessage,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  ThreadCopyError,
  type ThreadCopyErrorReason,
  type ThreadCopyExportInput,
  type ThreadCopyExportResult,
  type ThreadCopyImportInput,
  type ThreadCopyImportResult,
  type ThreadCopyPrepareUploadInput,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as AssetSigner from "../../assets/AssetSigner.ts";
import {
  deletePendingAttachment,
  issueAttachmentUploadUrl,
} from "../../assets/AttachmentUpload.ts";
import * as PendingUploadOwners from "../../assets/PendingUploadOwners.ts";
import { resolveAttachmentPathById } from "../../attachmentStore.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as ThreadImportService from "../../orchestration-v2/ThreadImportService.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as HandoffGit from "../../peer/handoff/HandoffGit.ts";
import * as HandoffImport from "../../peer/handoff/HandoffImport.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../../project/RepositoryIdentityResolver.ts";
import { isCollaboratorPrincipal } from "../../threadShare/ThreadAccessPolicy.ts";
import * as ThreadCopyBundles from "./ThreadCopyBundles.ts";

/** The conversation travels in one WebSocket answer and one request, possibly over the relay. */
const MAX_CONVERSATION_BYTES = 2 * 1024 * 1024;
const MAX_MESSAGES = 2_000;
const MAX_MESSAGE_CHARS = 200_000;

const fail = (reason: ThreadCopyErrorReason) => Effect.fail(new ThreadCopyError({ reason }));

/** Keeps the cause in the server log; the client sees only the reason. */
const failLogged = (reason: ThreadCopyErrorReason, event: string) => (cause: unknown) =>
  Effect.logWarning(event, { cause }).pipe(Effect.andThen(fail(reason)));

/** A message's share of the conversation budget, as JSON on the wire (as ThreadHandoff counts). */
const importedMessageBytes = (message: OrchestratorMcpImportedMessage) =>
  Buffer.byteLength(JSON.stringify(message)) + 1;

const hasValidTimestamps = (messages: ReadonlyArray<OrchestratorMcpImportedMessage>) =>
  messages.every((message) => Option.isSome(DateTime.make(message.createdAt)));

/** The client session a call comes from. */
export interface ThreadCopyCaller {
  readonly principal: AuthAccountPrincipal | undefined;
  readonly sessionId: AuthSessionId;
}

/** Copies are the owner's: a collaborator session on a shared thread never reaches them. */
const requireOwner = (caller: ThreadCopyCaller) =>
  isCollaboratorPrincipal(caller.principal) ? fail("not_owner") : Effect.void;

/** A bundle upload belongs to the session that prepared it, for one copy. */
const uploadOwnerOf = (caller: ThreadCopyCaller, copyId: string) =>
  `fwai-thread-copy:${caller.sessionId}:${copyId}`;

const BUNDLE_UPLOAD_MIME_TYPE = "application/x-git-bundle";

/**
 * Copies a thread to another environment of the same account. `exportThread` reads the
 * source without changing it; `prepareUpload` gives the target's upload slot for the bundle;
 * `importThread` lands the copy through upstream's thread import, as an ordinary thread (no link
 * origin) that waits for the user's first message.
 */
export class ThreadCopy extends Context.Service<
  ThreadCopy,
  {
    readonly exportThread: (
      caller: ThreadCopyCaller,
      input: ThreadCopyExportInput,
    ) => Effect.Effect<ThreadCopyExportResult, ThreadCopyError>;
    readonly prepareUpload: (
      caller: ThreadCopyCaller,
      input: ThreadCopyPrepareUploadInput,
    ) => Effect.Effect<AttachmentCreateUploadUrlResult, ThreadCopyError>;
    readonly importThread: (
      caller: ThreadCopyCaller,
      input: ThreadCopyImportInput,
    ) => Effect.Effect<ThreadCopyImportResult, ThreadCopyError>;
  }
>()("t3/fwai/threadCopy/ThreadCopy") {}

const make = Effect.gen(function* () {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projects = yield* ProjectService.ProjectService;
  const repositories = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
  const git = yield* HandoffGit.HandoffGit;
  const handoffImport = yield* HandoffImport.HandoffImport;
  const imports = yield* ThreadImportService.ThreadImportService;
  const uploadOwners = yield* PendingUploadOwners.PendingUploadOwners;
  const bundles = yield* ThreadCopyBundles.ThreadCopyBundles;
  const config = yield* ServerConfig.ServerConfig;
  const signer = yield* AssetSigner.AssetSigner;
  const fileSystem = yield* FileSystem.FileSystem;
  const random = yield* SecureRandom.SecureRandom;
  const environmentId = yield* ServerEnvironment.ServerEnvironment.pipe(
    Effect.flatMap((environment) => environment.getEnvironmentId),
  );

  const projectOf = (projectId: Parameters<typeof projects.getById>[0]) =>
    projects.getById(projectId).pipe(
      Effect.map(Option.getOrUndefined),
      Effect.orElseSucceed(() => undefined),
    );

  const repositoryKeyOf = (cwd: string) =>
    repositories.resolve(cwd).pipe(Effect.map((identity) => identity?.canonicalKey ?? null));

  const exportThread: ThreadCopy["Service"]["exportThread"] = Effect.fn("ThreadCopy.exportThread")(
    function* (caller, input) {
      yield* requireOwner(caller);
      const records = yield* threads
        .getThreadRecords(input.threadId, ["messages"], {
          messageRoles: ["user", "assistant"],
          recentMessageLimit: MAX_MESSAGES,
        })
        .pipe(Effect.orElseSucceed(() => null));
      if (records === null || records.thread.deletedAt !== null) return yield* fail("not_found");
      const thread = records.thread;

      const messages: Array<OrchestratorMcpImportedMessage> = [];
      let bytes = 0;
      for (const message of records.messages.toReversed()) {
        if (messages.length === MAX_MESSAGES) break;
        if (
          message.streaming ||
          message.notification !== undefined ||
          message.delegatedCompletion !== undefined ||
          message.text.trim() === ""
        )
          continue;
        const imported = {
          role: message.role === "user" ? ("user" as const) : ("assistant" as const),
          text: message.text.slice(0, MAX_MESSAGE_CHARS),
          createdAt: DateTime.formatIso(message.createdAt),
        };
        bytes += importedMessageBytes(imported);
        if (bytes > MAX_CONVERSATION_BYTES) break;
        messages.push(imported);
      }
      messages.reverse();

      const conversation = {
        source: { environmentId, threadId: thread.id },
        title: thread.title.trim().slice(0, 512) || "Copied thread",
        modelSelection: thread.modelSelection,
        runtimeMode: thread.runtimeMode,
        interactionMode: thread.interactionMode,
        messages,
      };
      if (!input.withCode) return conversation;

      const project = yield* projectOf(thread.projectId);
      const cwd = thread.worktreePath ?? project?.workspaceRoot;
      if (cwd === undefined || !(yield* git.canPack(cwd))) {
        return { ...conversation, codeSkipped: "not_a_repository" as const };
      }
      const exportId = (yield* random.uuidV4()).replaceAll("-", "");
      const packed = yield* bundles
        .create(exportId, caller.sessionId, (outDir) =>
          git
            .pack({ cwd, handoffId: exportId, outDir })
            .pipe(Effect.map((pack) => ({ file: pack.bundlePath, value: pack }))),
        )
        .pipe(
          Effect.catchTags({
            HandoffTooLargeError: () => fail("bundle_too_large"),
            HandoffNotARepositoryError: failLogged("bundle_pack_failed", "thread-copy.pack-failed"),
            HandoffMissingBaseError: failLogged("bundle_pack_failed", "thread-copy.pack-failed"),
            HandoffBranchCheckedOutError: failLogged(
              "bundle_pack_failed",
              "thread-copy.pack-failed",
            ),
            HandoffBranchDivergedError: failLogged("bundle_pack_failed", "thread-copy.pack-failed"),
            HandoffGitStepError: failLogged("bundle_pack_failed", "thread-copy.pack-failed"),
            ThreadCopyBundleStoreError: failLogged("failed", "thread-copy.bundle-store-failed"),
          }),
        );
      return {
        ...conversation,
        bundle: {
          downloadUrl: packed.downloadUrl,
          bundleId: exportId,
          sizeBytes: packed.value.bundleBytes,
          branch: packed.value.branch,
          tip: packed.value.tip,
          snapshot: packed.value.snapshot,
          repositoryKey: yield* repositoryKeyOf(project?.workspaceRoot ?? cwd),
        },
      };
    },
  );

  const prepareUpload: ThreadCopy["Service"]["prepareUpload"] = Effect.fn(
    "ThreadCopy.prepareUpload",
  )(function* (caller, input) {
    yield* requireOwner(caller);
    const issued = yield* issueAttachmentUploadUrl({
      type: "file",
      name: "thread-copy.bundle",
      mimeType: BUNDLE_UPLOAD_MIME_TYPE,
      sizeBytes: input.sizeBytes,
    }).pipe(
      Effect.provideService(ServerConfig.ServerConfig, config),
      Effect.provideService(AssetSigner.AssetSigner, signer),
      Effect.catch(failLogged("failed", "thread-copy.upload-url-failed")),
    );
    yield* uploadOwners.record(issued.attachmentId, uploadOwnerOf(caller, input.copyId));
    return issued;
  });

  const importThread: ThreadCopy["Service"]["importThread"] = Effect.fn("ThreadCopy.importThread")(
    function* (caller, input) {
      yield* requireOwner(caller);
      const bundle = input.bundle;
      const uploadOwner = uploadOwnerOf(caller, input.copyId);
      // Only this copy's own upload, prepared by this session, can be applied (or discarded) here.
      if (bundle !== undefined && !uploadOwners.owns(bundle.attachmentId, uploadOwner)) {
        return yield* fail("bundle_apply_failed");
      }
      // The upload is spent whatever happens, including a retry that finds the thread already made.
      const cleanupUpload =
        bundle === undefined
          ? Effect.void
          : deletePendingAttachment(bundle.attachmentId).pipe(
              Effect.provideService(ServerConfig.ServerConfig, config),
              Effect.provideService(FileSystem.FileSystem, fileSystem),
              Effect.ignore,
              Effect.andThen(uploadOwners.forget(bundle.attachmentId)),
            );
      return yield* Effect.gen(function* () {
        // Checked before anything is created: the import builds its events only after the bundle
        // has made the worktree and branch.
        if (!hasValidTimestamps(input.messages)) return yield* fail("invalid_conversation");
        const project = yield* projectOf(input.projectId);
        if (project === undefined || project.deletedAt !== null) return yield* fail("not_found");
        let workspace:
          | Effect.Effect<ThreadImportService.ImportedWorkspace, ThreadCopyError>
          | undefined;
        if (bundle !== undefined) {
          const targetKey = yield* repositoryKeyOf(project.workspaceRoot);
          if (bundle.repositoryKey === null || targetKey !== bundle.repositoryKey) {
            return yield* fail("project_mismatch");
          }
          const uploaded = resolveAttachmentPathById({
            attachmentsDir: config.attachmentsDir,
            attachmentId: bundle.attachmentId,
          });
          const size =
            uploaded === null
              ? undefined
              : yield* fileSystem.stat(uploaded).pipe(
                  Effect.map((info) => Number(info.size)),
                  Effect.orElseSucceed(() => undefined),
                );
          if (size !== undefined && size > PROVIDER_SEND_TURN_MAX_FILE_BYTES) {
            return yield* fail("bundle_too_large");
          }
          workspace = handoffImport
            .applyBundle({
              projectId: input.projectId,
              repoRoot: project.workspaceRoot,
              handoffId: bundle.bundleId,
              uploadOwner,
              fenced: false,
              bundle,
            })
            .pipe(
              Effect.catchTags({
                OrchestratorMcpFailure: failLogged(
                  "bundle_apply_failed",
                  "thread-copy.apply-failed",
                ),
              }),
            );
        }
        const imported = yield* imports
          .importThread({
            source: {
              environmentId: input.source.environmentId,
              threadId: input.source.threadId,
              handoffId: input.copyId,
            },
            projectId: input.projectId,
            title: input.title,
            modelSelection: input.modelSelection,
            runtimeMode: input.runtimeMode,
            interactionMode: input.interactionMode,
            messages: input.messages,
            // An ordinary thread here: no link origin, so no move card or limits.
            linkOrigin: undefined,
            ...(workspace === undefined ? {} : { workspace }),
          })
          .pipe(
            Effect.catchTags({
              ThreadImportWriteError: failLogged("failed", "thread-copy.import-failed"),
              ThreadImportOtherLinkError: failLogged("failed", "thread-copy.import-failed"),
              ThreadImportProjectMismatchError: failLogged("failed", "thread-copy.import-failed"),
            }),
          );
        return { threadId: imported.threadId };
      }).pipe(Effect.ensuring(cleanupUpload));
    },
  );

  return ThreadCopy.of({ exportThread, prepareUpload, importThread });
});

/**
 * With its own handle on upstream's handoff import and git: ws.ts builds fwai's handlers per
 * connection, from the runtime's services. Layers memoize by reference, so the pending-upload
 * owners here are the ones `HandoffImport` checks.
 */
export const layerWithGit = <E, R>(git: Layer.Layer<HandoffGit.HandoffGit, E, R>) =>
  Layer.effect(ThreadCopy, make).pipe(
    Layer.provide(
      Layer.mergeAll(PendingUploadOwners.layer, HandoffImport.layer.pipe(Layer.provideMerge(git))),
    ),
    Layer.provideMerge(ThreadCopyBundles.layer),
  );

export const layer = layerWithGit(HandoffGit.layer);
