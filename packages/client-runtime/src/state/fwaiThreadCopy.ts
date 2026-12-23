// fwai: copying a thread to another environment of the same account. The client carries
// the copy: it exports from the source, moves the git bundle through its own connections to both
// environments (direct or fwai Connect), and imports on the target. The source is left as it was.
import {
  type AttachmentCreateUploadUrlInput,
  type AttachmentDeleteInput,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  type EnvironmentId,
  type ProjectId,
  type ScopedThreadRef,
  isThreadCopyError,
  ThreadCopyErrorReason,
  type ThreadCopyExportResult,
  type ThreadCopyImportInput,
  type ThreadId,
  WS_METHODS,
} from "@t3tools/contracts";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { Atom, type AtomRegistry } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import type { PreparedConnection } from "../connection/model.ts";
import { resolveAssetUrl } from "./assets.ts";
import {
  clampFileAttachmentUploadBytes,
  deletePendingAttachmentUpload,
  runAttachmentUploadCycle,
} from "./attachments.ts";
import { mintMediaTicket } from "./deviceHubAccess.ts";
import { type AtomCommand, createEnvironmentRpcCommand, createRuntimeCommand } from "./runtime.ts";

export interface ThreadCopyRequest {
  readonly source: ScopedThreadRef;
  readonly targetEnvironmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly withCode: boolean;
  /** One per copy the user asks for: a retry of it lands on the same thread. */
  readonly copyId: string;
}

export interface ThreadCopyResult {
  readonly threadId: ThreadId;
  /** Code was asked for, but the thread is not in a git checkout: only the conversation came. */
  readonly codeSkipped: boolean;
}

const ThreadCopyFailureReason = Schema.Union([
  ThreadCopyErrorReason,
  Schema.Literal("unavailable"),
]);
/** `unavailable`: an environment could not be reached, or a transfer broke off. */
export type ThreadCopyFailureReason = typeof ThreadCopyFailureReason.Type;

/** A copy's failure by reason; an HTTP status only for a transfer the environment refused. */
export class ThreadCopyFailure extends Schema.TaggedError<ThreadCopyFailure>()(
  "ThreadCopyFailure",
  { reason: ThreadCopyFailureReason, httpStatus: Schema.optional(Schema.Number) },
) {
  override get message(): string {
    return threadCopyFailureMessage(this);
  }
}

const isThreadCopyFailure = Schema.is(ThreadCopyFailure);

const failure = (reason: ThreadCopyFailureReason, httpStatus?: number) =>
  new ThreadCopyFailure({ reason, ...(httpStatus === undefined ? {} : { httpStatus }) });

/** Any failure of a step as the copy reports it: the server's reason, else `unavailable`. */
export function toThreadCopyFailure(error: unknown): ThreadCopyFailure {
  if (isThreadCopyFailure(error)) return error;
  if (isThreadCopyError(error)) return failure(error.reason);
  return failure("unavailable");
}

/** What the dialog and sheet show for a failure; apps pass their resolver. */
export function threadCopyFailureMessage(
  value: Pick<ThreadCopyFailure, "reason" | "httpStatus">,
  resolve: M = mSource,
): string {
  switch (value.reason) {
    case "not_found":
      return resolve(msg("The thread or project no longer exists."));
    case "not_owner":
      return resolve(msg("Only the environment's owner can copy threads."));
    case "project_mismatch":
      return resolve(msg("The target project is not a checkout of the same repository."));
    case "bundle_too_large":
      return resolve(msg("The code changes are too large to copy."));
    case "bundle_pack_failed":
      return resolve(msg("The code changes could not be bundled on this environment."));
    case "bundle_apply_failed":
      return resolve(msg("The code changes could not be applied there."));
    case "invalid_conversation":
      return resolve(msg("The copied conversation is not valid."));
    case "failed":
      return resolve(msg("The thread could not be copied."));
    case "unavailable":
      return value.httpStatus === undefined
        ? resolve(msg("The environment could not be reached. Try again."))
        : resolve(
            msg`The environment refused the transfer (HTTP ${{ status: value.httpStatus }}).`,
          );
  }
}

type BundleOffer = NonNullable<ThreadCopyExportResult["bundle"]>;

/** The steps of a copy, injected so their order and the failures between them can be tested. */
export interface ThreadCopySteps<R> {
  readonly exportThread: (
    environmentId: EnvironmentId,
    input: { readonly threadId: ThreadId; readonly withCode: boolean },
  ) => Effect.Effect<ThreadCopyExportResult, ThreadCopyFailure, R>;
  /** Downloads the bundle from the source and uploads it to the target; returns the upload id. */
  readonly carryBundle: (
    request: ThreadCopyRequest,
    bundle: BundleOffer,
  ) => Effect.Effect<string, ThreadCopyFailure, R>;
  readonly importThread: (
    environmentId: EnvironmentId,
    input: ThreadCopyImportInput,
  ) => Effect.Effect<{ readonly threadId: ThreadId }, ThreadCopyFailure, R>;
  /** The largest upload the target takes from this client. */
  readonly maxUploadBytes: (environmentId: EnvironmentId) => number;
}

export const runThreadCopy = Effect.fn("ThreadCopy.run")(function* <R>(
  steps: ThreadCopySteps<R>,
  request: ThreadCopyRequest,
) {
  const exported = yield* steps.exportThread(request.source.environmentId, {
    threadId: request.source.threadId,
    withCode: request.withCode,
  });
  let bundle: ThreadCopyImportInput["bundle"];
  if (exported.bundle !== undefined) {
    if (exported.bundle.sizeBytes > steps.maxUploadBytes(request.targetEnvironmentId)) {
      return yield* failure("bundle_too_large");
    }
    const { downloadUrl: _downloadUrl, sizeBytes: _sizeBytes, ...ref } = exported.bundle;
    const attachmentId = yield* steps.carryBundle(request, exported.bundle);
    bundle = { attachmentId, ...ref };
  }
  const imported = yield* steps.importThread(request.targetEnvironmentId, {
    source: exported.source,
    copyId: request.copyId,
    projectId: request.projectId,
    title: exported.title,
    modelSelection: exported.modelSelection,
    runtimeMode: exported.runtimeMode,
    interactionMode: exported.interactionMode,
    messages: exported.messages,
    ...(bundle === undefined ? {} : { bundle }),
  });
  return {
    threadId: imported.threadId,
    codeSkipped: exported.codeSkipped !== undefined,
  } satisfies ThreadCopyResult;
});

interface AttachmentCommands<RE> {
  readonly remove: AtomCommand<
    { readonly environmentId: EnvironmentId; readonly input: AttachmentDeleteInput },
    unknown,
    RE
  >;
}

const BUNDLE_MIME_TYPE = "application/x-git-bundle";

interface UploadUrlRequest {
  readonly environmentId: EnvironmentId;
  readonly input: AttachmentCreateUploadUrlInput;
}

/**
 * The bundle's bytes from the source: its session cookie (credentialed, as cross-origin cookie
 * connections need), or a media ticket for bearer and DPoP sessions.
 */
const downloadBundle = Effect.fn("ThreadCopy.downloadBundle")(function* (
  prepared: PreparedConnection,
  downloadUrl: string,
) {
  const url = resolveAssetUrl(prepared.httpBaseUrl, downloadUrl);
  if (url === null) return yield* failure("unavailable");
  const target = new URL(url);
  if (prepared.httpAuthorization !== null) {
    const ticket = yield* mintMediaTicket(prepared);
    target.searchParams.set("wsTicket", Redacted.value(ticket.ticket));
  }
  const client = yield* HttpClient.HttpClient;
  const get = client.get(target.toString());
  const response = yield* prepared.httpAuthorization === null
    ? get.pipe(Effect.provideService(FetchHttpClient.RequestInit, { credentials: "include" }))
    : get;
  if (response.status !== 200) return yield* failure("unavailable", response.status);
  return new Uint8Array(yield* response.arrayBuffer);
}, Effect.mapError(toThreadCopyFailure));

/**
 * Partial inputs for `permissionAtom`: copying code needs more than copying the conversation, on
 * the source (reading the checkout) and on the target (writing a worktree and branch).
 */
export const THREAD_COPY_CODE_EXPORT_INPUT = { withCode: true } as const;
export const THREAD_COPY_CODE_IMPORT_INPUT = { bundle: {} } as const;

/** The target's limit for this client: what it advertises, within what a send may reference. */
export const threadCopyMaxUploadBytes = (advertised: number | undefined): number =>
  advertised === undefined
    ? PROVIDER_SEND_TURN_MAX_FILE_BYTES
    : clampFileAttachmentUploadBytes(advertised);

export function createThreadCopyAtoms<R, ER, RE>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | HttpClient.HttpClient | R, ER>,
  options: {
    /** Discards an upload that did not finish. */
    readonly attachments: AttachmentCommands<RE>;
    readonly readPreparedConnection: (environmentId: EnvironmentId) => PreparedConnection | null;
    /** `capabilities.fileAttachments.maxUploadBytes` from the environment's server config. */
    readonly readAdvertisedMaxUploadBytes: (environmentId: EnvironmentId) => number | undefined;
  },
) {
  const exportThread = createEnvironmentRpcCommand(runtime, {
    label: "environment-command:thread-copy:export",
    tag: WS_METHODS.threadCopyExport,
  });
  const importThread = createEnvironmentRpcCommand(runtime, {
    label: "environment-command:thread-copy:import",
    tag: WS_METHODS.threadCopyImport,
  });
  const prepareUpload = createEnvironmentRpcCommand(runtime, {
    label: "environment-command:thread-copy:prepare-upload",
    tag: WS_METHODS.threadCopyPrepareUpload,
  });

  const carryBundle = (registry: AtomRegistry.AtomRegistry) =>
    Effect.fn("ThreadCopy.carryBundle")(function* (
      request: ThreadCopyRequest,
      bundle: BundleOffer,
    ) {
      const source = options.readPreparedConnection(request.source.environmentId);
      if (source === null) return yield* failure("unavailable");
      const bytes = yield* downloadBundle(source, bundle.downloadUrl);
      const client = yield* HttpClient.HttpClient;
      const uploaded = yield* runAttachmentUploadCycle({
        registry,
        // The copy's own slot: only an import of this copy, from this session, can apply it.
        createUploadUrl: {
          label: prepareUpload.label,
          run: (registry, { environmentId, input }: UploadUrlRequest) =>
            prepareUpload.run(registry, {
              environmentId,
              input: { copyId: request.copyId, sizeBytes: input.sizeBytes },
            }),
        },
        remove: options.attachments.remove,
        environmentId: request.targetEnvironmentId,
        upload: {
          type: "file",
          name: `${bundle.snapshot.slice(0, 12)}.bundle`,
          mimeType: BUNDLE_MIME_TYPE,
          sizeBytes: bytes.byteLength,
        },
        resolveUploadUrl: (relativeUrl) => {
          const target = options.readPreparedConnection(request.targetEnvironmentId);
          return target === null ? null : resolveAssetUrl(target.httpBaseUrl, relativeUrl);
        },
        transport: (url) =>
          client
            .execute(
              HttpClientRequest.post(url).pipe(
                HttpClientRequest.bodyUint8Array(bytes, BUNDLE_MIME_TYPE),
              ),
            )
            .pipe(
              Effect.flatMap((response) =>
                response.status >= 200 && response.status < 300
                  ? Effect.void
                  : Effect.fail(
                      // The upload route answers 413 past the size this connection may send.
                      response.status === 413
                        ? failure("bundle_too_large")
                        : failure("unavailable", response.status),
                    ),
              ),
              Effect.mapError(toThreadCopyFailure),
            ),
      });
      if (uploaded.status === "uploaded") return uploaded.attachmentId;
      if (uploaded.attachmentId !== null) {
        deletePendingAttachmentUpload({
          registry,
          remove: options.attachments.remove,
          environmentId: request.targetEnvironmentId,
          attachmentId: uploaded.attachmentId,
        });
      }
      return yield* toThreadCopyFailure(uploaded.error);
    });

  const copy = createRuntimeCommand(runtime, {
    label: "environment-command:thread-copy:copy",
    execute: (request: ThreadCopyRequest, registry) =>
      runThreadCopy(
        {
          exportThread: (environmentId, input) =>
            exportThread
              .run(registry, { environmentId, input })
              .pipe(Effect.mapError(toThreadCopyFailure)),
          carryBundle: carryBundle(registry),
          importThread: (environmentId, input) =>
            importThread
              .run(registry, { environmentId, input })
              .pipe(Effect.mapError(toThreadCopyFailure)),
          maxUploadBytes: (environmentId) =>
            threadCopyMaxUploadBytes(options.readAdvertisedMaxUploadBytes(environmentId)),
        },
        request,
      ),
  });

  return {
    exportThread,
    importThread,
    prepareUpload,
    copy,
    /** `canCopyCodeAtom(source)(target)`: whether this client may copy code between them. */
    canCopyCodeAtom: Atom.family((source: EnvironmentId) =>
      Atom.family((target: EnvironmentId | null) =>
        Atom.make(
          (get) =>
            get(exportThread.permissionAtom(source, THREAD_COPY_CODE_EXPORT_INPUT)) &&
            get(importThread.permissionAtom(target, THREAD_COPY_CODE_IMPORT_INPUT)) &&
            get(prepareUpload.permissionAtom(target)),
        ).pipe(Atom.withLabel(`thread-copy:can-copy-code:${source}:${target}`)),
      ),
    ),
  };
}

export * from "./fwaiThreadCopyAction.ts";
