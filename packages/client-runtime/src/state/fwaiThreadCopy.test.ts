import { assert, it } from "@effect/vitest";
import {
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
  AuthOrchestrationOperateScope,
  AuthSourceControlWriteScope,
  clientRpcRequiredScopes,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ThreadCopyError,
  type ThreadCopyExportResult,
  type ThreadCopyImportInput,
  ThreadId,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import {
  runThreadCopy,
  THREAD_COPY_CODE_EXPORT_INPUT,
  THREAD_COPY_CODE_IMPORT_INPUT,
  threadCopyMaxUploadBytes,
  type ThreadCopySteps,
  toThreadCopyFailure,
} from "./fwaiThreadCopy.ts";

const laptop = EnvironmentId.make("environment:laptop");
const box = EnvironmentId.make("environment:box");
const request = {
  source: { environmentId: laptop, threadId: ThreadId.make("thread:laptop") },
  targetEnvironmentId: box,
  projectId: ProjectId.make("project:box"),
  withCode: true,
  copyId: "copy-1",
};
const exported: ThreadCopyExportResult = {
  source: request.source,
  title: "Flaky login test",
  modelSelection: { instanceId: ProviderInstanceId.make("claudeAgent"), model: "claude-haiku-4-5" },
  runtimeMode: "full-access",
  interactionMode: "default",
  messages: [{ role: "user", text: "Why?", createdAt: "2026-12-01T10:00:00.000Z" }],
};
const bundle = {
  downloadUrl: "/api/fwai/thread-copy/bundle/token",
  sizeBytes: 1024,
  bundleId: "0".repeat(32),
  branch: "fix/login",
  tip: "a".repeat(40),
  snapshot: "b".repeat(40),
  repositoryKey: "github.com/acme/app",
};

const stepsFor = (
  offer: ThreadCopyExportResult,
  maxUploadBytes = threadCopyMaxUploadBytes(undefined),
) => {
  const calls: Array<string> = [];
  let imported: ThreadCopyImportInput | undefined;
  const steps: ThreadCopySteps<never> = {
    exportThread: (environmentId) =>
      Effect.sync(() => calls.push(`export:${environmentId}`)).pipe(Effect.as(offer)),
    carryBundle: () => Effect.sync(() => calls.push("carry")).pipe(Effect.as("pending-upload")),
    importThread: (environmentId, input) =>
      Effect.sync(() => {
        calls.push(`import:${environmentId}`);
        imported = input;
      }).pipe(Effect.as({ threadId: ThreadId.make("thread:copy") })),
    maxUploadBytes: () => maxUploadBytes,
  };
  return { steps, calls, imported: () => imported };
};

it.effect("exports, carries the bundle, then imports it under the copy id", () =>
  Effect.gen(function* () {
    const { steps, calls, imported } = stepsFor({ ...exported, bundle });
    const result = yield* runThreadCopy(steps, request);
    assert.deepEqual(result, { threadId: ThreadId.make("thread:copy"), codeSkipped: false });
    assert.deepEqual(calls, [`export:${laptop}`, "carry", `import:${box}`]);
    assert.equal(imported()?.copyId, "copy-1");
    assert.deepEqual(imported()?.bundle, {
      attachmentId: "pending-upload",
      bundleId: bundle.bundleId,
      branch: bundle.branch,
      tip: bundle.tip,
      snapshot: bundle.snapshot,
      repositoryKey: bundle.repositoryKey,
    });
  }),
);

it.effect("copies only the conversation when the source has no git checkout", () =>
  Effect.gen(function* () {
    const { steps, calls, imported } = stepsFor({ ...exported, codeSkipped: "not_a_repository" });
    const result = yield* runThreadCopy(steps, request);
    assert.isTrue(result.codeSkipped);
    assert.deepEqual(calls, [`export:${laptop}`, `import:${box}`]);
    assert.isUndefined(imported()?.bundle);
  }),
);

it.effect("stops before downloading a bundle larger than the target takes", () =>
  Effect.gen(function* () {
    // The target advertises 1 MB; a larger value is clamped to what a send may reference.
    assert.equal(threadCopyMaxUploadBytes(2 * 1024 * 1024 * 1024), 50 * 1024 * 1024);
    const { steps, calls } = stepsFor(
      { ...exported, bundle: { ...bundle, sizeBytes: 2 * 1024 * 1024 } },
      threadCopyMaxUploadBytes(1024 * 1024),
    );
    const failure = yield* runThreadCopy(steps, request).pipe(Effect.flip);
    assert.equal(failure.reason, "bundle_too_large");
    assert.deepEqual(calls, [`export:${laptop}`]);
  }),
);

it("keeps the server's reason and calls everything else unavailable", () => {
  assert.equal(
    toThreadCopyFailure(new ThreadCopyError({ reason: "project_mismatch" })).reason,
    "project_mismatch",
  );
  assert.equal(toThreadCopyFailure(new Error("socket closed")).reason, "unavailable");
});

// The dialog and sheet grey out "Include code changes" from these: the server checks the same scopes.
it("asks more of both ends when the copy carries code", () => {
  assert.deepEqual(clientRpcRequiredScopes(WS_METHODS.threadCopyExport, { withCode: false }), [
    AuthOrchestrationOperateScope,
  ]);
  assert.deepEqual(
    clientRpcRequiredScopes(WS_METHODS.threadCopyExport, THREAD_COPY_CODE_EXPORT_INPUT),
    [AuthOrchestrationOperateScope, AuthFilesystemReadScope],
  );
  assert.deepEqual(clientRpcRequiredScopes(WS_METHODS.threadCopyImport, {}), [
    AuthOrchestrationOperateScope,
  ]);
  for (const [method, input] of [
    [WS_METHODS.threadCopyImport, THREAD_COPY_CODE_IMPORT_INPUT],
    [WS_METHODS.threadCopyPrepareUpload, undefined],
  ] as const) {
    assert.deepEqual(clientRpcRequiredScopes(method, input), [
      AuthOrchestrationOperateScope,
      AuthFilesystemWriteScope,
      AuthSourceControlWriteScope,
    ]);
  }
});
