import { assert, it } from "@effect/vitest";
import {
  type ChatBot,
  EventId,
  MessageId,
  type OrchestrationV2Run,
  ThreadId,
} from "@t3tools/contracts";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";

import * as ChatBotStore from "../chatBot/ChatBotStore.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import {
  environmentId,
  inEnvironmentDatabase,
  layerEnvironment,
  seedThread,
  sendUserMessage,
} from "../orchestration-v2/fwai/fwaiRuntime.testkit.ts";
import { linkPeerId } from "./LinkDecider.ts";
import * as LinkService from "./LinkService.ts";

// A thread a group chat's AI runs in holds group members' words: it never joins a link group,
// assigns or takes tasks, or reports its replies to linked peers.

/** Binds `threadId` as a live group AI in the environment's chat bot store. */
const bindGroupBot = (threadId: ThreadId) => inEnvironmentDatabase(bindGroupBotIn(threadId));

const bindGroupBotIn = (threadId: ThreadId) =>
  ChatBotStore.ChatBotStore.use((store) =>
    store.bots.pipe(
      Effect.flatMap((bots) =>
        store.replaceBots([
          ...bots,
          {
            id: `bot-${threadId}`,
            conversationId: "group-1",
            name: `Bot ${threadId}`,
            ownerUserId: "owner",
            ownerUsername: "owner",
            environmentId: environmentId as never as ChatBot["environmentId"],
            threadId,
            status: "active",
            pausedReason: null,
            policy: {
              mentionPolicy: "all_members",
              selectedUserIds: [],
              runtimeModeCeiling: null,
              allowSchedules: true,
            },
            createdSeq: 1,
            lastReplySeq: null,
            createdAt: "2026-12-05T10:00:00.000Z",
          },
        ]),
      ),
    ),
  ).pipe(Effect.provide(ChatBotStore.layer));

const endRun = (run: OrchestrationV2Run, reply: string) =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    yield* sink.write({
      events: [
        {
          id: EventId.make(`event:reply:${run.id}`),
          type: "message.updated" as const,
          threadId: run.threadId,
          runId: run.id,
          occurredAt: now,
          payload: {
            id: MessageId.make(`message:reply:${run.id}`),
            threadId: run.threadId,
            runId: run.id,
            nodeId: null,
            role: "assistant" as const,
            text: reply,
            attachments: [],
            streaming: false,
            createdBy: "agent" as const,
            creationSource: "server" as const,
            createdAt: now,
            updatedAt: now,
          },
        },
        {
          id: EventId.make(`event:end:${run.id}`),
          type: "run.updated",
          threadId: run.threadId,
          runId: run.id,
          occurredAt: now,
          payload: {
            ...run,
            status: "completed",
            startedAt: run.startedAt ?? now,
            completedAt: now,
          },
        },
      ],
    });
  });

const failureCode = <A, E extends { readonly code: string }>(effect: Effect.Effect<A, E>) =>
  effect.pipe(
    Effect.result,
    Effect.map((result) => (Result.isFailure(result) ? result.failure.code : "ok")),
  );

it.layer(Layer.merge(layerEnvironment(environmentId), ProviderContinuationRequests.layer))(
  "link groups and group AIs",
  (it) => {
    it.effect("refuses a group AI's thread as a link group member", () =>
      Effect.gen(function* () {
        const links = yield* LinkService.LinkService;
        const bot = yield* seedThread("bound-member", "bound");
        const other = yield* seedThread("bound-other", "other");
        yield* bindGroupBot(bot);
        const code = yield* failureCode(
          links.create({
            name: "With a group AI",
            members: [
              { threadId: bot, purpose: "" },
              { threadId: other, purpose: "" },
            ],
          }),
        );
        assert.equal(code, "invalid_request");
      }),
    );

    it.effect("refuses a group request's side chat as a link group member, bound or not", () =>
      Effect.gen(function* () {
        const links = yield* LinkService.LinkService;
        const side = yield* seedThread(
          "delivery-side",
          "side",
          ThreadId.make("chat-bot-delivery-d1"),
        );
        const other = yield* seedThread("delivery-other", "other");
        const code = yield* failureCode(
          links.create({
            name: "With a group request",
            members: [
              { threadId: side, purpose: "" },
              { threadId: other, purpose: "" },
            ],
          }),
        );
        assert.equal(code, "invalid_request");
      }),
    );

    it.effect("refuses the personal agent's window and request threads as members", () =>
      Effect.gen(function* () {
        const links = yield* LinkService.LinkService;
        const other = yield* seedThread("agent-other", "other");
        for (const [key, id] of [
          ["agent-window", "personal-agent-7d3c1a2e-58a1-4f8e-9c2b-1f0e6a9b4d21"],
          ["agent-request", "personal-agent-req-areq_1"],
        ] as const) {
          const own = yield* seedThread(key, key, ThreadId.make(id));
          const code = yield* failureCode(
            links.create({
              name: "With the agent",
              members: [
                { threadId: own, purpose: "" },
                { threadId: other, purpose: "" },
              ],
            }),
          );
          assert.equal(code, "invalid_request");
        }
      }),
    );

    it.effect("stops assigning to or from a thread once it became a group AI", () =>
      Effect.gen(function* () {
        const links = yield* LinkService.LinkService;
        const caller = yield* seedThread("assign-caller", "caller");
        const target = yield* seedThread("assign-target", "target");
        yield* links.create({
          name: "Before binding",
          members: [
            { threadId: caller, purpose: "" },
            { threadId: target, purpose: "" },
          ],
        });
        yield* sendUserMessage(caller, "assign-start", "Go");
        yield* bindGroupBot(target);
        assert.equal(
          yield* failureCode(
            links.assign({ callerThreadId: caller, peerId: linkPeerId(target), task: "x" }),
          ),
          "invalid_request",
        );
        yield* bindGroupBot(caller);
        assert.equal(
          yield* failureCode(
            links.assign({ callerThreadId: caller, peerId: linkPeerId(target), task: "x" }),
          ),
          "invalid_request",
        );
      }),
    );

    it.effect("keeps a group AI's replies out of its peers' activity", () =>
      Effect.gen(function* () {
        const links = yield* LinkService.LinkService;
        const peer = yield* seedThread("activity-peer", "peer");
        const bot = yield* seedThread("activity-bot", "bot");
        yield* links.create({
          name: "Activity",
          members: [
            { threadId: peer, purpose: "" },
            { threadId: bot, purpose: "" },
          ],
        });
        yield* bindGroupBot(bot);
        const run = yield* sendUserMessage(bot, "activity-run", "alice: the launch date is secret");
        yield* endRun(run, "Noted: the launch date.");
        yield* links.recordActivity(bot, run.id);
        assert.deepEqual(yield* links.activity(peer), []);
      }),
    );
  },
);
