import { expect, it } from "@effect/vitest";
import {
  AuthSessionId,
  EnvironmentId,
  type FwaiClientAction,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as FwaiClientActions from "../../../fwai/clientActions/FwaiClientActions.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import type { FwaiCallerRun } from "../chatBotCaller.ts";
import * as ThreadCopyTool from "./threadCopy.ts";

// fwai_thread_copy from the tool call to the app the message came from: the server only names the
// thread and its project; the app lists where it can go and carries the copy, as its dialog does.

const environmentId = EnvironmentId.make("environment:laptop");
const cloud = EnvironmentId.make("environment:cloud");
const threadId = ThreadId.make("thread:copy-me");
const projectId = ProjectId.make("project:mcp-test");

const TARGETS = [
  {
    environmentId: cloud,
    label: "Cloud",
    projects: [{ projectId: ProjectId.make("project:cloud-shop"), title: "Shop", withCode: true }],
  },
];

/** The thread's latest run, which a new turn advances. */
let latestRunId: string | null = "run:1";

const layerFor = (fwaiRun: FwaiCallerRun | undefined) =>
  McpToolAccess.HandlersLayer.layer(ThreadCopyTool.layer).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        FwaiClientActions.layer,
        Layer.succeed(ThreadManagementService.ThreadManagementService, {
          getThreadShell: (id: ThreadId) =>
            Effect.sync(() => ({ ...liveThreadShell(id), latestRunId }) as never),
        } as Partial<
          ThreadManagementService.ThreadManagementService["Service"]
        > as ThreadManagementService.ThreadManagementService["Service"]),
        Layer.succeed(McpInvocationContext.McpInvocationContext, {
          environmentId,
          requestNamespace: "provider:copy",
          thread: {
            threadId,
            providerSessionId: "provider:copy",
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
          client: undefined,
          capabilities: new Set(["orchestration" as const]),
          issuedAt: 0,
          ...(fwaiRun === undefined ? {} : { fwaiRun }),
        }),
      ),
    ),
  );

/** The web app the message came from: lists the dialog's targets and copies into the cloud. */
const serveWeb = (asked: Array<FwaiClientAction>) =>
  Effect.gen(function* () {
    const actions = yield* FwaiClientActions.FwaiClientActions;
    const web = { sessionId: AuthSessionId.make("session-web") };
    const requests = yield* actions.connect(web, { surface: "web" });
    yield* Stream.runForEach(requests, (request) =>
      Effect.gen(function* () {
        asked.push(request.request);
        const result =
          request.request.action === "thread_copy_targets"
            ? { action: "thread_copy_targets" as const, targets: TARGETS }
            : { action: "thread_copy" as const, threadId: ThreadId.make("thread:copied") };
        yield* actions.respond(web, {
          requestId: request.requestId,
          outcome: { type: "ok", result },
        });
      }).pipe(Effect.orDie),
    ).pipe(Effect.forkScoped);
  });

const call = (params: Record<string, unknown>) =>
  Effect.gen(function* () {
    const toolkit = yield* ThreadCopyTool.ThreadCopyToolkit;
    const results = yield* toolkit
      .handle("fwai_thread_copy", params as never)
      .pipe(Stream.unwrap, Stream.runCollect);
    return (results.at(-1)?.result ?? {}) as Record<string, unknown>;
  });

it.effect("the app the message came from lists the targets and carries the copy", () =>
  Effect.gen(function* () {
    const asked: Array<FwaiClientAction> = [];
    yield* serveWeb(asked);
    expect(yield* call({ action: "targets" })).toEqual({ targets: TARGETS });
    const copied = yield* call({
      action: "copy",
      targetEnvironmentId: cloud,
      projectId: "project:cloud-shop",
      withCode: true,
    });
    expect(copied).toEqual({
      threadId: "thread:copied",
      link: formatThreadLink({ environmentId: cloud, threadId: ThreadId.make("thread:copied") }),
    });
    expect(asked[0]).toEqual({ action: "thread_copy_targets", sourceProjectId: projectId });
    expect(asked[1]).toMatchObject({
      action: "thread_copy",
      threadId,
      sourceProjectId: projectId,
      targetEnvironmentId: cloud,
      projectId: "project:cloud-shop",
      withCode: true,
    });
    // A retry of the same copy, with nothing new in the thread, reuses its copy id.
    yield* call({
      action: "copy",
      targetEnvironmentId: cloud,
      projectId: "project:cloud-shop",
      withCode: true,
    });
    expect((asked[2] as { copyId: string }).copyId).toBe((asked[1] as { copyId: string }).copyId);
    // After another turn it is a new copy.
    latestRunId = "run:2";
    yield* call({
      action: "copy",
      targetEnvironmentId: cloud,
      projectId: "project:cloud-shop",
      withCode: true,
    });
    expect((asked[3] as { copyId: string }).copyId).not.toBe(
      (asked[1] as { copyId: string }).copyId,
    );
  }).pipe(Effect.provide(layerFor({ originClientSessionId: "session-web" })), Effect.scoped),
);

it.effect("a run no app started has no app to carry a copy", () =>
  Effect.gen(function* () {
    expect(yield* call({ action: "targets" })).toMatchObject({ code: "no_origin_client" });
    expect(
      yield* call({ action: "copy", targetEnvironmentId: cloud, projectId: "project:cloud-shop" }),
    ).toMatchObject({ code: "no_origin_client" });
  }).pipe(Effect.provide(layerFor(undefined)), Effect.scoped),
);

it.effect("a copy names its target and project", () =>
  Effect.gen(function* () {
    yield* serveWeb([]);
    expect(yield* call({ action: "copy", projectId: "project:cloud-shop" })).toMatchObject({
      code: "invalid_request",
    });
    expect(yield* call({ action: "copy", targetEnvironmentId: cloud })).toMatchObject({
      code: "invalid_request",
    });
  }).pipe(Effect.provide(layerFor({ originClientSessionId: "session-web" })), Effect.scoped),
);
