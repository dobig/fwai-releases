import { assert, it } from "@effect/vitest";
import type { NodeId, ThreadId } from "@t3tools/contracts";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import {
  environmentId,
  layerEnvironment,
  seedThread,
  sendUserMessage,
} from "../orchestration-v2/fwai/fwaiRuntime.testkit.ts";
import { linkPeerId } from "./LinkDecider.ts";
import * as LinkService from "./LinkService.ts";

// R139: fwai_link_assign from the owner's run on a credential a collaborator's run reached acts as
// that collaborator, under its ceiling: what `/mcp` auth held the request to reaches the task run.

const linkTaskRun = (threadId: ThreadId, taskId: NodeId) =>
  Orchestrator.OrchestratorV2.use((orchestrator) =>
    orchestrator
      .getThreadProjection(threadId)
      .pipe(
        Effect.map((projection) => projection.runs.find((run) => run.linkTask?.taskId === taskId)!),
      ),
  );

const assignAs = (key: string, callerRun?: LinkService.LinkAssignCallerRun) =>
  Effect.gen(function* () {
    const links = yield* LinkService.LinkService;
    const fwai = yield* seedThread(`${key}-fwai`, "fwai_code");
    const gateway = yield* seedThread(`${key}-gateway`, "llm_gateway");
    // The owner's own run: no account, no ceiling.
    yield* sendUserMessage(fwai, `${key}-start`, "Wire it");
    yield* links.create({
      name: key,
      members: [
        { threadId: fwai, purpose: "owns fwai_code" },
        { threadId: gateway, purpose: "owns llm_gateway" },
      ],
    });
    const { taskId } = yield* links.assign({
      callerThreadId: fwai,
      peerId: linkPeerId(gateway),
      task: "Add a /v1/scopes endpoint",
      ...(callerRun === undefined ? {} : { callerRun }),
    });
    return yield* linkTaskRun(gateway, taskId);
  });

it.layer(Layer.merge(layerEnvironment(environmentId), ProviderContinuationRequests.layer))(
  "link assign as the calling request",
  (it) => {
    it.effect(
      "a collaborator-tainted caller's task runs as that collaborator, under its ceiling",
      () =>
        Effect.gen(function* () {
          const peerRun = yield* assignAs("tainted", {
            actingAccountId: "account:bob",
            runtimeModeCeiling: "approval-required",
          });
          assert.equal(peerRun.actingAccountId, "account:bob");
          assert.equal(peerRun.runtimeModeCeiling, "approval-required");
        }),
    );

    it.effect("the owner's untainted caller's task stays the owner's", () =>
      Effect.gen(function* () {
        const peerRun = yield* assignAs("owner", {});
        assert.isUndefined(peerRun.actingAccountId);
        assert.isUndefined(peerRun.runtimeModeCeiling);
      }),
    );
  },
);
