import { expect, it } from "@effect/vitest";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import {
  type LinkGroup as LinkGroupRecord,
  type McpLinkGroupInput,
  type NodeId,
  type ThreadId,
} from "@t3tools/contracts";
import { agentMcpToolName } from "@t3tools/shared/fwaiMcpNames";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import { linkPeerId } from "../../../link/LinkDecider.ts";
import * as LinkService from "../../../link/LinkService.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import {
  environmentId,
  layerEnvironment,
  seedThread,
  sendUserMessage,
} from "../../../orchestration-v2/fwai/fwaiRuntime.testkit.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as LinkGroup from "./linkGroup.ts";

// The tool drives the real LinkService: what it changes, the service's own snapshot shows.

const client = (access: "full-access" | "approval-required") =>
  Layer.succeed(McpInvocationContext.McpInvocationContext, {
    environmentId,
    requestNamespace: `client:${access}`,
    thread: undefined,
    client: { sessionId: `session-${access}`, label: "fwai CLI", access },
    capabilities: new Set(["orchestration" as const]),
    issuedAt: 0,
  });

const layer = (access: "full-access" | "approval-required") =>
  McpToolAccess.HandlersLayer.layer(LinkGroup.layer).pipe(Layer.provideMerge(client(access)));

const call = (
  input: McpLinkGroupInput,
  access: "full-access" | "approval-required" = "full-access",
) =>
  Effect.gen(function* () {
    const toolkit = yield* LinkGroup.LinkGroupToolkit;
    return yield* toolkit.handle("fwai_link_group", input as never).pipe(
      Stream.unwrap,
      Stream.runCollect,
      Effect.map((parts) => parts.at(-1)?.result),
    );
  }).pipe(Effect.provide(layer(access)));

const snapshot = LinkService.LinkService.use((links) => links.snapshot);

it("agents see it as fwai_code_link_group", () => {
  expect(agentMcpToolName(LinkGroup.LinkGroupToolkit.tools.fwai_link_group.name)).toBe(
    "fwai_code_link_group",
  );
});

it.layer(Layer.merge(layerEnvironment(environmentId), ProviderContinuationRequests.layer))(
  "fwai_link_group",
  (it) => {
    it.effect("creates, edits, pauses, resumes and ends a group in LinkService", () =>
      Effect.gen(function* () {
        const app = yield* seedThread("group-app", "app");
        const api = yield* seedThread("group-api", "api");
        const docs = yield* seedThread("group-docs", "docs");

        const created = (yield* call({
          action: "create",
          name: "release",
          members: [
            { threadId: app, purpose: "owns the app" },
            { threadId: api, purpose: "owns the api" },
          ],
        })) as { linkId: string; groups: ReadonlyArray<unknown> };
        const linkId = created.linkId as McpLinkGroupInput["linkId"] & string;
        const groupIn = (groups: ReadonlyArray<LinkGroupRecord>) =>
          groups.find((group) => group.linkId === linkId);
        expect(groupIn((yield* snapshot).groups)).toMatchObject({
          name: "release",
          status: "active",
          members: [{ threadId: app }, { threadId: api }],
        });
        expect(yield* call({ action: "list" })).toEqual({ groups: (yield* snapshot).groups });

        yield* call({ action: "set_member", linkId, threadId: docs, purpose: "writes docs" });
        // A purpose left out keeps the member's own.
        yield* call({ action: "set_member", linkId, threadId: docs });
        expect(groupIn((yield* snapshot).groups)?.members).toContainEqual(
          expect.objectContaining({ threadId: docs, purpose: "writes docs" }),
        );
        yield* call({ action: "remove_member", linkId, threadId: docs });
        expect(groupIn((yield* snapshot).groups)?.members.map((member) => member.threadId)).toEqual(
          [app, api],
        );

        yield* call({ action: "pause", linkId });
        expect(groupIn((yield* snapshot).groups)?.status).toBe("paused");
        yield* call({ action: "resume", linkId });
        expect(groupIn((yield* snapshot).groups)?.status).toBe("active");

        expect(yield* call({ action: "end", linkId })).toEqual({ groups: [] });
        expect((yield* snapshot).groups).toEqual([]);
      }),
    );

    it.effect("stops a link task's chain and reads it back", () =>
      Effect.gen(function* () {
        const links = yield* LinkService.LinkService;
        const app = yield* seedThread("chain-app", "app");
        const api = yield* seedThread("chain-api", "api");
        yield* sendUserMessage(app, "chain-start", "Ship the endpoint");
        yield* call({
          action: "create",
          name: "chain",
          members: [
            { threadId: app, purpose: "owns the app" },
            { threadId: api, purpose: "owns the api" },
          ],
        });
        const { taskId } = yield* links.assign({
          callerThreadId: app,
          peerId: linkPeerId(api),
          task: "Add the endpoint",
        });
        const chainId = yield* chainOf(app, taskId);
        expect(yield* call({ action: "chain", chainId })).toMatchObject({
          chain: { chainId, stopped: false },
        });

        yield* call({ action: "stop_task", threadId: app, taskId: taskId as NodeId });
        expect(yield* call({ action: "chain", chainId })).toMatchObject({
          chain: { chainId, stopped: true },
        });
      }),
    );

    it.effect("names a missing field, and refuses changes below full access", () =>
      Effect.gen(function* () {
        const app = yield* seedThread("refused-app", "app");
        const api = yield* seedThread("refused-api", "api");
        expect(yield* call({ action: "pause" })).toMatchObject({
          code: "invalid_request",
          message: "pause needs `linkId`.",
        });
        const before = (yield* snapshot).groups.length;
        const refused = yield* call(
          {
            action: "create",
            name: "sneaky",
            members: [
              { threadId: app, purpose: "" },
              { threadId: api, purpose: "" },
            ],
          },
          "approval-required",
        );
        expect(refused).toMatchObject({ code: "capability_denied" });
        expect((yield* snapshot).groups).toHaveLength(before);
        // Reading stays open to it.
        expect(yield* call({ action: "list" }, "approval-required")).toHaveProperty("groups");
      }),
    );
  },
);

const chainOf = (threadId: ThreadId, taskId: NodeId) =>
  Orchestrator.OrchestratorV2.use((orchestrator) =>
    orchestrator
      .getThreadProjection(threadId)
      .pipe(
        Effect.map(
          (projection) => projection.subagents.find((task) => task.id === taskId)!.link!.chainId,
        ),
      ),
  );
