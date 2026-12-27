// fwai: the personal agent inbox from memory, beside the chat fixture: colleagues ask your agent
// (a proposal ready, one still coming, one decided on a phone and waiting for the computer), and
// you asked theirs, at each step of the way. Your agent sits on the chat fixture's own bot thread,
// when it has one. Decide and cancel change memory only, as the channel does: they wait.
import { type AgentRequest, AgentRequestId, EnvironmentId, ThreadId } from "@t3tools/contracts";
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
    {
      ...request({
        id: "fixture-agent-request-carol",
        from: "fixture-user-carol",
        threadTitle: "Billing export",
        minutesAgo: 40,
        body: "Is the CSV billing export safe to run against production during business hours, or should I wait for tonight's window?",
        context: null,
        proposal: {
          summary:
            "Carol asks whether the billing export can run on production during the day. It reads from the replica and is throttled.",
          action: { kind: "answer" },
          draft:
            "Yes: the export reads from the read replica and throttles itself to 200 rows a second, so it does not touch the primary. Run it whenever you like.",
          disclosure: ["How the billing export reads and throttles"],
          suspicious: [],
          proposedAt: at(38),
        },
      }),
      submitted: {
        commandId: "fixture-command-carol",
        kind: "decide",
        at: at(12),
        expiresAt: at(12 - 7 * 24 * 60),
      },
    },
  ];
}

/** What you asked colleagues' agents, at each step on the way. */
function sent(nowMs: number, thread: ChatFixtureOwnBotThread | undefined): Array<AgentRequest> {
  const at = (minutesAgo: number) =>
    DateTime.formatIso(DateTime.makeUnsafe(nowMs - minutesAgo * MINUTE));
  const asked = (
    input: Pick<AgentRequest, "body" | "status" | "execution"> & {
      readonly id: string;
      readonly to: string;
      readonly minutesAgo: number;
      readonly progress?: AgentRequest["progress"];
    },
  ): AgentRequest => ({
    id: AgentRequestId.make(input.id),
    organizationId: "fixture-org",
    from: {
      accountId: FIXTURE_SELF_ID,
      environmentId: EnvironmentId.make(thread?.environmentId ?? "fixture-environment-self"),
      threadId: ThreadId.make(thread?.threadId ?? "fixture-thread-self"),
      threadTitle: "Planning",
    },
    toAccountId: input.to,
    body: input.body,
    context: null,
    status: input.status,
    proposal: null,
    decision: null,
    execution: input.execution,
    reply: null,
    forwardedFrom: null,
    forwardedTo: null,
    createdAt: at(input.minutesAgo),
    updatedAt: at(input.minutesAgo),
    expiresAt: at(input.minutesAgo - 7 * 24 * 60),
    ...(input.progress === undefined ? {} : { progress: input.progress }),
  });
  return [
    asked({
      id: "fixture-agent-asked-sent",
      to: "fixture-user-alice",
      minutesAgo: 3,
      status: "pending",
      execution: null,
      progress: "sent",
      body: "Which feature flags does the 2.4 rollout still depend on?",
    }),
    asked({
      id: "fixture-agent-asked-received",
      to: "fixture-user-bob",
      minutesAgo: 14,
      status: "pending",
      execution: null,
      progress: "received",
      body: "Do the Android e2e runs need the new emulator image before Friday?",
    }),
    asked({
      id: "fixture-agent-asked-answered",
      to: "fixture-user-carol",
      minutesAgo: 30,
      status: "pending",
      execution: null,
      progress: "answered",
      body: "Can you share the billing export runbook with me?",
    }),
    asked({
      id: "fixture-agent-asked-running",
      to: "fixture-user-alice",
      minutesAgo: 55,
      status: "accepted",
      execution: { state: "running", detail: null, result: null, updatedAt: at(50) },
      body: "Please start a thread that drafts the 2.4 upgrade checklist.",
    }),
  ];
}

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
    outbox: sent(nowMs, agentThread),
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
    // As on the channel: the decision waits for the computer that handles the request.
    decide: ({ requestId }) =>
      update(requestId, (request, at) => ({
        ...request,
        submitted: {
          commandId: `fixture-command-${requestId}`,
          kind: "decide",
          at,
          expiresAt: request.expiresAt,
        },
      })),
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
