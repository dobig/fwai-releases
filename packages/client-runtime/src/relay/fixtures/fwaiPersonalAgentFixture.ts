// fwai: the personal agent inbox and the threads shared with you beside the chat fixture:
// colleagues ask your agent and you asked theirs, at each step of the way. The real share service
// and channel engine run against a relay in memory; a decision waits for the computer, and one on
// Bob's request never hears back ("Result unknown").
import { type AgentRequest, AgentRequestId, EnvironmentId, ThreadId } from "@t3tools/contracts";
import {
  RelayClientAgentBlock,
  RelayClientAgentCancel,
  RelayClientAgentDecide,
  RelayClientAgentDisable,
  RelayClientAgentTopic,
  RelayClientSharesTopic,
  type RelayClientAgentValue,
  type RelayClientSyncResponse,
} from "@t3tools/contracts/fwai/relayApi";
import type { RelaySharedThread } from "@t3tools/contracts/relay";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as AgentSharesSync from "../fwaiSync/agentSharesSync.ts";
import {
  ClientSyncTransportFailure,
  type ClientSyncTransport,
  type OperationOutcome,
} from "../fwaiSync/clientSyncEngine.ts";
import * as RelayPersonalAgent from "../personalAgent.ts";
import * as RelaySharedThreads from "../sharedThreads.ts";
import { type ChatFixtureOwnBotThread, FIXTURE_SELF_ID } from "./fwaiChatFixtureData.ts";

export interface PersonalAgentFixtureOptions {
  /** Where your agent runs. */
  readonly ownBotThread?: ChatFixtureOwnBotThread | undefined;
  /** A real thread Alice's share points at, so opening it shows a thread. */
  readonly sharedThread?: ChatFixtureOwnBotThread | undefined;
  /** `legacy`: the relay serves neither topic nor type, so its old endpoints answer. */
  readonly sync?: "channel" | "legacy" | undefined;
  /** From this many seconds after start it counts as offline: a simulator cannot drop its network. */
  readonly offlineAfterSeconds?: number | undefined;
}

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
    {
      ...request({
        id: "fixture-agent-request-dave",
        from: "fixture-user-dave",
        threadTitle: "Staging certificates",
        minutesAgo: 18,
        body: "Does the staging TLS certificate renew on its own, or do I need to rotate it by hand before it expires next week?",
        context: null,
        proposal: {
          summary:
            "Dave asks whether the staging certificate renews by itself. The ops thread says it renews 30 days before expiry.",
          action: { kind: "answer" },
          draft:
            "It renews on its own, 30 days before expiry; the last renewal ran on the 3rd. Nothing to rotate by hand.",
          disclosure: ["When the staging certificate renews"],
          suspicious: [],
          proposedAt: at(16),
        },
      }),
      // Dave withdrew it; your computer has yet to confirm.
      submitted: {
        commandId: "fixture-command-dave",
        kind: "cancel",
        at: at(4),
        expiresAt: at(-7 * 24 * 60),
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

/** Threads colleagues shared with you, one of them with the whole team. */
function shares(sharedThread: ChatFixtureOwnBotThread | undefined): Array<RelaySharedThread> {
  return [
    {
      environmentId: EnvironmentId.make(sharedThread?.environmentId ?? "fixture-environment-alice"),
      threadId: ThreadId.make(sharedThread?.threadId ?? "fixture-thread-alice-release"),
      title: "Release checklist 2.4",
      ownerSub: "fixture-user-alice",
      role: "collaborator",
      targetKind: "account",
      online: true,
      requireApproval: true,
    },
    {
      environmentId: EnvironmentId.make("fixture-environment-bob"),
      threadId: ThreadId.make("fixture-thread-bob-e2e"),
      title: "Android e2e flakes",
      ownerSub: "fixture-user-bob",
      role: "viewer",
      targetKind: "account",
      online: false,
    },
    {
      environmentId: EnvironmentId.make("fixture-environment-carol"),
      threadId: ThreadId.make("fixture-thread-carol-billing"),
      title: "Billing export runbook",
      ownerSub: "fixture-user-carol",
      role: "viewer",
      targetKind: "organization",
      online: true,
    },
  ];
}

/** What this relay serves; another feature on the same engine is told `unsupported`. */
const AGENT_TOPICS = new Set<string>([RelayClientAgentTopic.topic, RelayClientSharesTopic.topic]);
const AGENT_TYPES = new Set<string>([
  RelayClientAgentDecide.type,
  RelayClientAgentCancel.type,
  RelayClientAgentBlock.type,
  RelayClientAgentDisable.type,
]);

/** Decisions on this request run, but their reply never comes while their ttl lasts. */
const UNANSWERED = "fixture-agent-request-bob";

type Result = RelayClientSyncResponse["results"][number];

/**
 * The relay's side of the channel in memory: receipts by message id, both topics as one value
 * each, and the old endpoints on the same data. The real share service and engine run on it.
 */
const relay =
  (options: PersonalAgentFixtureOptions): AgentSharesSync.AgentSharesRelay =>
  (app) =>
    Effect.gen(function* () {
      const agentThread = options.ownBotThread;
      const legacy = options.sync === "legacy";
      const nowMs = yield* Clock.currentTimeMillis;
      const threads = shares(options.sharedThread);
      let value: RelayClientAgentValue = {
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
        blocked: [],
        turnedOff: false,
      };
      const receipts = new Map<string, Result>();
      const change = (requestId: string, next: (request: AgentRequest) => AgentRequest) => {
        const found = value.inbox.some((request) => request.id === requestId);
        if (!found && !value.outbox.some((request) => request.id === requestId)) return false;
        const swap = (list: ReadonlyArray<AgentRequest>) =>
          list.map((request) => (request.id === requestId ? next(request) : request));
        value = { ...value, inbox: swap(value.inbox), outbox: swap(value.outbox) };
        return true;
      };
      const run = (type: string, body: Record<string, unknown>, at: string): string | null => {
        switch (type) {
          case RelayClientAgentDecide.type:
            // As on the channel: the decision waits for the computer that handles the request.
            return change(String(body.requestId), (request) => ({
              ...request,
              submitted: {
                commandId: `fixture-command-${request.id}`,
                kind: "decide",
                at,
                expiresAt: request.expiresAt,
              },
            }))
              ? null
              : "not_found";
          case RelayClientAgentCancel.type:
            // On the channel a withdrawal waits for the computer handling it, which never answers here.
            return change(String(body.requestId), (request) =>
              legacy
                ? { ...request, status: "cancelled", updatedAt: at }
                : { ...request, cancelling: true },
            )
              ? null
              : "not_found";
          case RelayClientAgentBlock.type: {
            const accountId = String(body.accountId);
            const others = value.blocked.filter((id) => id !== accountId);
            value = { ...value, blocked: body.blocked === true ? [...others, accountId] : others };
            return null;
          }
          default:
            value = { ...value, agent: null, turnedOff: true };
            return null;
        }
      };

      const transport: ClientSyncTransport = (request) =>
        Effect.gen(function* () {
          const at = DateTime.formatIso(yield* DateTime.now);
          const results: Array<Result> = [];
          let lost = false;
          for (const raw of request.send) {
            const message = raw as {
              readonly id: Result["id"];
              readonly type: string;
              readonly ttlSeconds: number;
              readonly body: Record<string, unknown>;
            };
            let result = receipts.get(message.id);
            // Another feature's type on the one engine: not this relay's.
            if (!AGENT_TYPES.has(message.type)) {
              results.push({ id: message.id, refused: "unsupported" });
              continue;
            }
            if (result === undefined) {
              const refused =
                message.ttlSeconds === 0 ? "expired" : run(message.type, message.body, at);
              result =
                refused === null
                  ? { id: message.id }
                  : { id: message.id, refused, data: { message: "That request does not exist." } };
              receipts.set(message.id, result);
            }
            if (message.body.requestId === UNANSWERED && message.ttlSeconds > 0) lost = true;
            results.push(result);
          }
          if (lost) return yield* new ClientSyncTransportFailure({ reason: "failed" });
          const served = request.have.filter((item) => AGENT_TOPICS.has(item.topic));
          const receive = served.flatMap((item) => {
            const body = item.topic === RelayClientAgentTopic.topic ? value : { threads };
            const pos = JSON.stringify(body);
            return item.pos === pos ? [] : [{ topic: item.topic, key: item.key, pos, body }];
          });
          return {
            results,
            receive,
            unsupported: [
              ...new Set(
                request.have.flatMap((item) => (AGENT_TOPICS.has(item.topic) ? [] : [item.topic])),
              ),
            ],
            pending: [],
          } satisfies RelayClientSyncResponse;
        });
      // An older relay: it serves no topic and no type, and nothing it is sent runs.
      const legacyTransport: ClientSyncTransport = (request) =>
        Effect.succeed({
          results: request.send.map((raw) => ({
            id: (raw as { readonly id: Result["id"] }).id,
            refused: "unsupported",
          })),
          receive: [],
          unsupported: [...new Set(request.have.map((item) => item.topic))],
          pending: [],
        } satisfies RelayClientSyncResponse);

      const startMs = yield* Clock.currentTimeMillis;
      const offlineAfter = options.offlineAfterSeconds;
      return {
        transport: legacy ? legacyTransport : transport,
        online:
          offlineAfter === undefined
            ? app.online
            : Effect.flatMap(Clock.currentTimeMillis, (at) =>
                at - startMs >= offlineAfter * 1_000 ? Effect.succeed(false) : app.online,
              ),
        account: Effect.succeed(FIXTURE_SELF_ID),
        legacyShares: Effect.succeed(threads),
        legacyAgent: (agent) =>
          SubscriptionRef.set(agent, { value: Option.some(value), error: Option.none() }),
        legacyOperation: (type, body) =>
          Effect.gen(function* () {
            const refused = run(
              type,
              body as Record<string, unknown>,
              DateTime.formatIso(yield* DateTime.now),
            );
            if (refused !== null) {
              return {
                _tag: "Refused",
                code: refused,
                data: { message: "That request does not exist." },
              } satisfies OperationOutcome;
            }
            const requestId = (body as { readonly requestId?: unknown }).requestId;
            const request = [...value.inbox, ...value.outbox].find(
              (entry) => entry.id === requestId,
            );
            return {
              _tag: "Accepted",
              data: request ?? {
                agent: value.agent,
                blocked: value.blocked,
                turnedOff: value.turnedOff === true,
              },
            } satisfies OperationOutcome;
          }),
      };
    });

/** In place of the relay: the client's sync engine runs on the fixture's relay. */
export const relayOverride = (options: PersonalAgentFixtureOptions) =>
  Layer.succeed(AgentSharesSync.AgentSharesRelayOverride, relay(options));

/**
 * The fixture's RelayPersonalAgent, on the client's sync engine as in the app. Signing in reads
 * both topics, as the push channel opening would.
 */
export const layer = Layer.effect(
  RelayPersonalAgent.RelayPersonalAgent,
  Effect.gen(function* () {
    const shared = yield* RelaySharedThreads.RelaySharedThreads;
    const sync = shared.agentSync;
    if (sync === null) return yield* Effect.die("The fixture relay runs the message channel.");
    yield* sync.signIn;
    yield* sync.engine.pushConnected;
    const state = yield* SubscriptionRef.make(RelayPersonalAgent.EMPTY_RELAY_PERSONAL_AGENT_STATE);
    return yield* RelayPersonalAgent.onChannel(sync, state, (accountIds) =>
      Effect.succeed(accountIds),
    );
  }),
);
