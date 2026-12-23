import { describe, expect, it } from "@effect/vitest";
import {
  type AgentRequest,
  AgentRequestId,
  EnvironmentId,
  type FwaiClientAction,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { Atom, AtomRegistry } from "effect/reactivity";

import * as Connectivity from "../connection/connectivity.ts";
import { ConnectionTransientError, type NetworkStatus } from "../connection/model.ts";
import * as ClientCapabilities from "../platform/capabilities.ts";
import * as ManagedRelay from "../relay/managedRelay.ts";
import * as RelayPersonalAgent from "../relay/personalAgent.ts";
import * as RelaySharedThreads from "../relay/sharedThreads.ts";
import {
  createFwaiRelayClientActions,
  fwaiAcceptDecision,
  runFwaiRelayPersonalAgentClientAction,
  runFwaiRelaySharingClientAction,
} from "./fwaiRelayClientActions.ts";
import { createPersonalAgentAtoms } from "./personalAgent.ts";
import { createSharedThreadAtoms } from "./sharing.ts";

const inMemory = <I, S>(tag: Context.Key<I, S>, members: Partial<S>) =>
  Layer.succeed(tag, members as S);

const incoming: AgentRequest = {
  id: AgentRequestId.make("request-in"),
  organizationId: "org-1",
  from: {
    accountId: "user-bob",
    environmentId: EnvironmentId.make("environment-bob"),
    threadId: ThreadId.make("thread-bob"),
    threadTitle: "Bob's thread",
  },
  toAccountId: "user-me",
  body: "Where is the checklist?",
  context: null,
  status: "pending",
  proposal: {
    summary: "Decline politely",
    action: { kind: "decline" },
    draft: "I can't share that.",
    disclosure: [],
    suspicious: [],
    proposedAt: "2026-01-01T00:00:00.000Z",
  },
  decision: null,
  execution: null,
  reply: null,
  forwardedFrom: null,
  forwardedTo: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  expiresAt: "2026-01-08T00:00:00.000Z",
};

interface World {
  network: NetworkStatus;
  signedIn: boolean;
  /** What the relay answers a list with: loaded, or a failed read the service only records. */
  relay: "ok" | "failing";
  readonly decided: Array<unknown>;
  readonly orgRefreshes: Array<number>;
}

const setup = Effect.gen(function* () {
  const world: World = {
    network: "online",
    signedIn: true,
    relay: "ok",
    decided: [],
    orgRefreshes: [],
  };
  const sharedState = yield* SubscriptionRef.make(
    RelaySharedThreads.EMPTY_RELAY_SHARED_THREADS_STATE,
  );
  const orgState = yield* SubscriptionRef.make(RelaySharedThreads.EMPTY_ORG_SHARE_REQUESTS_STATE);
  const agentState = yield* SubscriptionRef.make(
    RelayPersonalAgent.EMPTY_RELAY_PERSONAL_AGENT_STATE,
  );
  const failure = Option.some(
    new ConnectionTransientError({ reason: "network", detail: "The relay did not answer." }),
  );
  const layer = Layer.mergeAll(
    inMemory(Connectivity.Connectivity, { status: Effect.sync(() => world.network) }),
    inMemory(ClientCapabilities.CloudSession, {
      clerkToken: Effect.suspend(() =>
        world.signedIn
          ? Effect.succeed("token")
          : Effect.fail(new ConnectionTransientError({ reason: "network", detail: "signed out" })),
      ),
    }),
    inMemory(RelaySharedThreads.RelaySharedThreads, {
      state: sharedState,
      orgRequests: orgState,
      refresh: SubscriptionRef.update(sharedState, (state) =>
        world.relay === "ok"
          ? { ...state, loaded: true, error: Option.none() }
          : { ...state, error: failure },
      ),
      refreshOrgRequests: Effect.suspend(() => {
        world.orgRefreshes.push(world.orgRefreshes.length);
        return SubscriptionRef.set(orgState, {
          requests: world.relay === "ok" ? [] : undefined,
          arrived: [],
        });
      }),
    }),
    inMemory(RelayPersonalAgent.RelayPersonalAgent, {
      state: agentState,
      refresh: SubscriptionRef.update(agentState, (state) =>
        world.relay === "ok"
          ? { ...state, inbox: [incoming], loaded: true, error: Option.none() }
          : { ...state, error: failure },
      ),
      decide: (input) =>
        Effect.sync(() => {
          world.decided.push(input);
          return { ...incoming, status: "replied" as const };
        }),
    }),
    inMemory(ManagedRelay.ManagedRelayClient, {
      decideOrgShareRequest: (input) =>
        Effect.succeed({
          id: input.requestId,
          status: input.decision === "approve" ? ("active" as const) : ("rejected" as const),
        }),
    }),
  );
  const runtime = Atom.runtime(layer);
  const registry = AtomRegistry.make();
  yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
  const actions = createFwaiRelayClientActions({
    runtime,
    registry,
    sharedThreads: createSharedThreadAtoms(runtime),
    personalAgent: createPersonalAgentAtoms(runtime),
  });
  return { world, actions };
});

type Sharing = Extract<FwaiClientAction, { readonly action: "relay_sharing" }>;
type Agent = Extract<FwaiClientAction, { readonly action: "relay_personal_agent" }>;
const sharing = (fields: Omit<Sharing, "action">): Sharing => ({
  action: "relay_sharing",
  ...fields,
});
const agent = (fields: Omit<Agent, "action">): Agent => ({
  action: "relay_personal_agent",
  ...fields,
});

describe("fwai relay client actions", () => {
  it.effect("answers what the relay listed", () =>
    Effect.gen(function* () {
      const { actions } = yield* setup;
      const threads = yield* Effect.promise(() =>
        runFwaiRelaySharingClientAction(actions, sharing({ operation: "shared_threads" })),
      );
      expect(threads).toEqual({
        type: "ok",
        result: { action: "relay_sharing", sharedThreads: [] },
      });
      const requests = yield* Effect.promise(() =>
        runFwaiRelayPersonalAgentClientAction(actions, agent({ operation: "requests" })),
      );
      expect(requests).toMatchObject({ result: { inbox: [{ id: "request-in" }] } });
    }).pipe(Effect.scoped),
  );

  it.effect("fails offline, signed out or on a failed read instead of answering stale lists", () =>
    Effect.gen(function* () {
      const { world, actions } = yield* setup;
      const failed = (run: () => Promise<unknown>) =>
        Effect.promise(() =>
          run().then(
            () => "answered",
            (error: Error) => error.message,
          ),
        );
      const reads = [
        () => runFwaiRelaySharingClientAction(actions, sharing({ operation: "shared_threads" })),
        () => runFwaiRelaySharingClientAction(actions, sharing({ operation: "org_requests" })),
        () => runFwaiRelayPersonalAgentClientAction(actions, agent({ operation: "requests" })),
      ];
      world.network = "offline";
      for (const read of reads) expect(yield* failed(read)).toContain("offline");
      world.network = "online";
      world.signedIn = false;
      for (const read of reads) expect(yield* failed(read)).toContain("not signed in");
      world.signedIn = true;
      world.relay = "failing";
      expect(yield* failed(reads[0]!)).toContain("did not answer");
      // Not "not an org owner": the relay never said.
      expect(yield* failed(reads[1]!)).toContain("has not listed");
      expect(yield* failed(reads[2]!)).toContain("did not answer");
    }).pipe(Effect.scoped),
  );

  it.effect("refreshes the pending org requests after a decision", () =>
    Effect.gen(function* () {
      const { world, actions } = yield* setup;
      const decided = yield* Effect.promise(() =>
        runFwaiRelaySharingClientAction(
          actions,
          sharing({ operation: "approve_org_request", requestId: "org-request-1" }),
        ),
      );
      expect(decided).toMatchObject({
        result: { orgDecision: { id: "org-request-1", status: "active" } },
      });
      expect(world.orgRefreshes).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.effect("accepts as the approval card does: a proposed decline becomes an answer", () =>
    Effect.gen(function* () {
      const { world, actions } = yield* setup;
      yield* Effect.promise(() =>
        runFwaiRelayPersonalAgentClientAction(
          actions,
          agent({ operation: "accept", requestId: AgentRequestId.make("request-in") }),
        ),
      );
      expect(world.decided).toEqual([
        {
          requestId: "request-in",
          decision: { decision: "accept", action: { kind: "answer" }, text: "I can't share that." },
        },
      ]);
    }).pipe(Effect.scoped),
  );

  it("takes the tool's edits like the card's", () => {
    expect(
      fwaiAcceptDecision(incoming, "See docs/release.md.", {
        kind: "forward",
        toAccountId: "user-carol",
      }),
    ).toEqual({ decision: "forward", toAccountId: "user-carol", text: "See docs/release.md." });
    expect(fwaiAcceptDecision(incoming, undefined, { kind: "answer" })).toEqual({
      decision: "accept",
      action: { kind: "answer" },
      text: "I can't share that.",
    });
    expect(() => fwaiAcceptDecision({ ...incoming, proposal: null }, undefined, undefined)).toThrow(
      "give `text`",
    );
    // Before any proposal, the owner can still answer in their own words, as on the card.
    expect(fwaiAcceptDecision({ ...incoming, proposal: null }, "Here.", undefined)).toEqual({
      decision: "accept",
      action: { kind: "answer" },
      text: "Here.",
    });
  });

  it("accepts environment actions without a reply, and bounds a forward", () => {
    const action = {
      kind: "grant_access" as const,
      needs: [{ kind: "read_folder" as const, projectId: ProjectId.make("project-docs") }],
    };
    const grant = { ...incoming, proposal: { ...incoming.proposal!, action, draft: "" } };
    expect(fwaiAcceptDecision(grant, undefined, undefined)).toEqual({
      decision: "accept",
      action,
      text: "",
    });
    // An answer still needs its words.
    const answer = {
      ...grant,
      proposal: { ...grant.proposal, action: { kind: "answer" as const } },
    };
    expect(() => fwaiAcceptDecision(answer, undefined, undefined)).toThrow("give `text`");
    expect(() =>
      fwaiAcceptDecision(incoming, "x".repeat(8_001), {
        kind: "forward",
        toAccountId: "user-carol",
      }),
    ).toThrow("at most 8000 characters");
  });
});
