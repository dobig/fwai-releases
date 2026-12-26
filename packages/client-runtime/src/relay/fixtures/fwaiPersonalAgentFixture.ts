// fwai: the personal agent inbox (#22) from memory, beside the chat fixture: two colleagues ask
// your agent, one with a proposal ready and one still waiting for it, so the request cards can be
// checked without an account. Your agent sits on the chat fixture's own bot thread, when it has
// one. Decide and cancel change memory only.
import {
  type AgentDecision,
  type AgentDecisionRecord,
  type AgentRequest,
  AgentRequestId,
  type AgentRequestStatus,
  EnvironmentId,
  ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { ManagedRelayRequestFailedError } from "../managedRelay.ts";
import * as RelayPersonalAgent from "../personalAgent.ts";
import { type ChatFixtureOwnBotThread, FIXTURE_SELF_ID } from "./fwaiChatFixtureData.ts";

const MINUTE = 60_000;

function requests(nowMs: number): Array<AgentRequest> {
  const at = (minutesAgo: number) =>
    DateTime.formatIso(DateTime.makeUnsafe(nowMs - minutesAgo * MINUTE));
  const request = (
    input: Pick<AgentRequest, "body" | "context" | "proposal"> & {
      readonly id: string;
      readonly from: string;
      readonly threadTitle: string;
      readonly minutesAgo: number;
    },
  ): AgentRequest => ({
    id: AgentRequestId.make(input.id),
    organizationId: "fixture-org",
    from: {
      accountId: input.from,
      environmentId: EnvironmentId.make("fixture-environment-colleague"),
      threadId: ThreadId.make(`fixture-thread-${input.id}`),
      threadTitle: input.threadTitle,
    },
    toAccountId: FIXTURE_SELF_ID,
    body: input.body,
    context: input.context,
    status: "pending",
    proposal: input.proposal,
    decision: null,
    execution: null,
    reply: null,
    forwardedFrom: null,
    forwardedTo: null,
    createdAt: at(input.minutesAgo),
    updatedAt: at(input.minutesAgo - 2),
    expiresAt: at(input.minutesAgo - 7 * 24 * 60),
  });
  return [
    request({
      id: "fixture-agent-request-alice",
      from: "fixture-user-alice",
      threadTitle: "Release notes 2.4",
      minutesAgo: 25,
      body: "Which migrations ship in 2.4, and does any of them need downtime? I'm writing the upgrade section of the release notes and want to get the order right.",
      context: null,
      proposal: {
        summary:
          "Alice asks which database migrations ship in 2.4 and whether any needs downtime. The DB migrations thread lists three; none locks a table for long.",
        action: { kind: "answer" },
        draft:
          "2.4 ships three migrations, in this order: 0042 adds the scheduled task pause columns, 0043 backfills them, and 0044 drops the old webhook table. None needs downtime; 0043 runs in batches of 5,000 rows and took about 40 seconds on staging.",
        disclosure: [
          'Migration names and order from the "DB migrations" thread',
          "Backfill timing measured on staging",
        ],
        suspicious: [],
        proposedAt: at(23),
      },
    }),
    request({
      id: "fixture-agent-request-bob",
      from: "fixture-user-bob",
      threadTitle: "Android e2e flakes",
      minutesAgo: 6,
      body: "Can your agent look at why the Android e2e suite times out on the G4 runner? It passes locally.",
      context: null,
      proposal: null,
    }),
  ];
}

const decided = (decision: AgentDecision): AgentRequestStatus =>
  decision.decision === "accept"
    ? "accepted"
    : decision.decision === "reject"
      ? "rejected"
      : "forwarded";

const notFound = () =>
  new ManagedRelayRequestFailedError({
    action: "call relay personal agent",
    cause: new Error("The fixture has no such request."),
  });

const make = Effect.fn("FwaiPersonalAgentFixture.make")(function* (
  agentThread: ChatFixtureOwnBotThread | undefined,
) {
  const nowMs = yield* Clock.currentTimeMillis;
  const state = yield* SubscriptionRef.make<RelayPersonalAgent.RelayPersonalAgentState>({
    ...RelayPersonalAgent.EMPTY_RELAY_PERSONAL_AGENT_STATE,
    inbox: requests(nowMs),
    agent:
      agentThread === undefined
        ? null
        : {
            environmentId: EnvironmentId.make(agentThread.environmentId),
            threadId: ThreadId.make(agentThread.threadId),
            enabledAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs - 3 * 24 * 60 * MINUTE)),
          },
    loaded: true,
    error: Option.none(),
  });

  const update = (requestId: string, change: (request: AgentRequest, at: string) => AgentRequest) =>
    Effect.gen(function* () {
      const at = DateTime.formatIso(yield* DateTime.now);
      const current = yield* SubscriptionRef.get(state);
      const found = current.inbox.find((request) => request.id === requestId);
      if (found === undefined) return yield* notFound();
      const next = change(found, at);
      yield* SubscriptionRef.set(state, {
        ...current,
        inbox: current.inbox.map((request) => (request.id === requestId ? next : request)),
      });
      return next;
    });

  return RelayPersonalAgent.RelayPersonalAgent.of({
    state,
    refresh: Effect.void,
    decide: ({ requestId, decision }) =>
      update(requestId, (request, at) => {
        const record: AgentDecisionRecord = {
          by: FIXTURE_SELF_ID,
          at,
          action:
            decision.decision === "accept"
              ? decision.action
              : decision.decision === "forward"
                ? { kind: "forward", toAccountId: decision.toAccountId }
                : { kind: "decline" },
          text: decision.decision === "reject" ? "" : decision.text,
          reason: decision.decision === "reject" ? (decision.reason ?? null) : null,
        };
        return { ...request, status: decided(decision), decision: record, updatedAt: at };
      }),
    cancel: (requestId) =>
      update(requestId, (request, at) => ({ ...request, status: "cancelled", updatedAt: at })),
    setBlocked: ({ accountId, blocked }) =>
      SubscriptionRef.update(state, (current) => ({
        ...current,
        blocked: blocked
          ? [...current.blocked.filter((id) => id !== accountId), accountId]
          : current.blocked.filter((id) => id !== accountId),
      })),
    disable: SubscriptionRef.update(state, (current) => ({ ...current, agent: null })),
    availability: (accountIds) => Effect.succeed(accountIds),
  });
});

/** The fixture's RelayPersonalAgent; `agentThread` is where your agent runs. */
export const layer = (agentThread?: ChatFixtureOwnBotThread) =>
  Layer.effect(RelayPersonalAgent.RelayPersonalAgent, make(agentThread));
