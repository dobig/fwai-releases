// fwai: the relay sharing and personal agent requests a tool asks this client for, done with this
// client's own account through the same services its sharing screens and request cards call.
// Web, desktop and mobile share this.
import {
  AGENT_REQUEST_BODY_MAX_LENGTH,
  type AgentDecision,
  type AgentRequest,
  agentActionNeedsEnvironment,
  type FwaiClientAction,
  type FwaiClientActionResult,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type { Atom, AtomRegistry } from "effect/reactivity";

import * as Connectivity from "../connection/connectivity.ts";
import * as ClientCapabilities from "../platform/capabilities.ts";
import * as RelayPersonalAgent from "../relay/personalAgent.ts";
import * as RelaySharedThreads from "../relay/sharedThreads.ts";
import { acceptDecision } from "../sharing/personalAgent.ts";
import type { createPersonalAgentAtoms } from "./personalAgent.ts";
import {
  type AtomCommand,
  type AtomCommandResult,
  createRuntimeCommand,
  runAtomCommand,
  squashAtomCommandFailure,
} from "./runtime.ts";
import type { createSharedThreadAtoms } from "./sharing.ts";
import type { FwaiClientActionOutcome } from "./fwaiClientActions.ts";

type SharingRequest = Extract<FwaiClientAction, { readonly action: "relay_sharing" }>;
type PersonalAgentRequest = Extract<FwaiClientAction, { readonly action: "relay_personal_agent" }>;
type SharingResult = Omit<
  Extract<FwaiClientActionResult, { readonly action: "relay_sharing" }>,
  "action"
>;

/** Why a read did not reach the relay; the tool hears it instead of a stale or empty list. */
export class FwaiRelayReadError extends Schema.TaggedError<FwaiRelayReadError>()(
  "FwaiRelayReadError",
  { message: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {}

/** Offline or signed out, the services keep their last (or empty) state and report no error. */
const reachable = Effect.gen(function* () {
  const connectivity = yield* Connectivity.Connectivity;
  if ((yield* connectivity.status) === "offline") {
    return yield* new FwaiRelayReadError({
      message: "This client is offline, so it cannot reach fwai Connect.",
    });
  }
  const session = yield* ClientCapabilities.CloudSession;
  yield* session.clerkToken.pipe(
    Effect.mapError(
      (cause) =>
        new FwaiRelayReadError({ message: "This client is not signed in to fwai.", cause }),
    ),
  );
});

const failedRead =
  (fallback: string) =>
  (state: {
    readonly error: Option.Option<{ readonly message: string }>;
    readonly loaded: boolean;
  }) =>
    Option.isSome(state.error)
      ? Effect.fail(new FwaiRelayReadError({ message: state.error.value.message }))
      : state.loaded
        ? Effect.void
        : Effect.fail(new FwaiRelayReadError({ message: fallback }));

export interface FwaiRelayClientActions {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly sharedThreads: ReturnType<typeof createSharedThreadAtoms>;
  readonly personalAgent: ReturnType<typeof createPersonalAgentAtoms>;
  readonly readSharedThreads: AtomCommand<
    void,
    RelaySharedThreads.RelaySharedThreadsState,
    unknown
  >;
  readonly readOrgRequests: AtomCommand<void, RelaySharedThreads.OrgShareRequestsState, unknown>;
  readonly readPersonalAgent: AtomCommand<
    void,
    RelayPersonalAgent.RelayPersonalAgentState,
    unknown
  >;
}

/** Re-reads from the relay, then answers with what the client then holds. */
export function createFwaiRelayClientActions<R, E>(input: {
  readonly runtime: Atom.AtomRuntime<
    | RelaySharedThreads.RelaySharedThreads
    | RelayPersonalAgent.RelayPersonalAgent
    | Connectivity.Connectivity
    | ClientCapabilities.CloudSession
    | R,
    E
  >;
  readonly registry: AtomRegistry.AtomRegistry;
  readonly sharedThreads: ReturnType<typeof createSharedThreadAtoms>;
  readonly personalAgent: ReturnType<typeof createPersonalAgentAtoms>;
}): FwaiRelayClientActions {
  const readSharedThreads = createRuntimeCommand(input.runtime, {
    label: "fwai-client-actions:shared-threads",
    execute: Effect.fn("fwaiClientActions.shared_threads")(function* (_input: void) {
      yield* reachable;
      const service = yield* RelaySharedThreads.RelaySharedThreads;
      yield* service.refresh;
      const state = yield* SubscriptionRef.get(service.state);
      yield* failedRead("fwai Connect has not listed the shared threads yet.")(state);
      return state;
    }),
  });
  const readOrgRequests = createRuntimeCommand(input.runtime, {
    label: "fwai-client-actions:org-share-requests",
    execute: Effect.fn("fwaiClientActions.org_share_requests")(function* (_input: void) {
      yield* reachable;
      const service = yield* RelaySharedThreads.RelaySharedThreads;
      yield* service.refreshOrgRequests;
      const state = yield* SubscriptionRef.get(service.orgRequests);
      if (state.requests === undefined) {
        return yield* new FwaiRelayReadError({
          message: "fwai Connect has not listed the organization's share requests yet.",
        });
      }
      return state;
    }),
  });
  const readPersonalAgent = createRuntimeCommand(input.runtime, {
    label: "fwai-client-actions:personal-agent",
    execute: Effect.fn("fwaiClientActions.personal_agent")(function* (_input: void) {
      yield* reachable;
      const service = yield* RelayPersonalAgent.RelayPersonalAgent;
      yield* service.refresh;
      const state = yield* SubscriptionRef.get(service.state);
      yield* failedRead("fwai Connect has not listed the agent's requests yet.")(state);
      return state;
    }),
  });
  return {
    registry: input.registry,
    sharedThreads: input.sharedThreads,
    personalAgent: input.personalAgent,
    readSharedThreads,
    readOrgRequests,
    readPersonalAgent,
  };
}

const settled = async <A, E>(result: Promise<AtomCommandResult<A, E>>): Promise<A> => {
  const answer = await result;
  if (answer._tag === "Success") return answer.value;
  const failure = squashAtomCommandFailure(answer);
  throw failure instanceof Error ? failure : new Error(String(failure));
};

const need = <A>(value: A | undefined, name: string): A => {
  if (value === undefined) throw new Error(`The request has no ${name}.`);
  return value;
};

export async function runFwaiRelaySharingClientAction(
  actions: FwaiRelayClientActions,
  request: SharingRequest,
): Promise<FwaiClientActionOutcome> {
  const run = <W, A, Err>(command: AtomCommand<W, A, Err>, value: W) =>
    settled(runAtomCommand(actions.registry, command, value));
  const ok = (fields: SharingResult): FwaiClientActionOutcome => ({
    type: "ok",
    result: { action: "relay_sharing", ...fields },
  });
  switch (request.operation) {
    case "shared_threads": {
      const state = await run(actions.readSharedThreads, undefined);
      return ok({ sharedThreads: state.threads });
    }
    case "org_requests": {
      const state = await run(actions.readOrgRequests, undefined);
      return ok({ orgRequests: state.requests ?? null });
    }
    case "approve_org_request":
    case "reject_org_request": {
      const decision = await run(actions.sharedThreads.decideOrgShareRequest, {
        requestId: need(request.requestId, "requestId"),
        decision: request.operation === "approve_org_request" ? "approve" : "reject",
      });
      // The pending list and its badge follow the decision, as after the screen's own buttons.
      await runAtomCommand(
        actions.registry,
        actions.sharedThreads.refreshOrgShareRequests,
        undefined,
      );
      return ok({ orgDecision: decision });
    }
    case "preview_invite":
      return ok({
        invite: await run(actions.sharedThreads.previewInvite, {
          token: need(request.token, "token"),
        }),
      });
    case "accept_invite": {
      const token = need(request.token, "token");
      let label = request.label;
      if (label === undefined) {
        const preview = await run(actions.sharedThreads.previewInvite, { token });
        if (preview === null) return ok({ accepted: null });
        label = preview.ownerUsername
          ? `${preview.ownerUsername}'s environment`
          : "A shared environment";
      }
      return ok({ accepted: await run(actions.sharedThreads.acceptInvite, { token, label }) });
    }
  }
}

export async function runFwaiRelayPersonalAgentClientAction(
  actions: FwaiRelayClientActions,
  request: PersonalAgentRequest,
): Promise<FwaiClientActionOutcome> {
  const run = <W, A, Err>(command: AtomCommand<W, A, Err>, value: W) =>
    settled(runAtomCommand(actions.registry, command, value));
  const agent = actions.personalAgent;
  switch (request.operation) {
    case "requests": {
      const state = await run(actions.readPersonalAgent, undefined);
      return {
        type: "ok",
        result: {
          action: "relay_personal_agent",
          inbox: state.inbox,
          outbox: state.outbox,
          blocked: state.blocked,
        },
      };
    }
    case "accept": {
      const requestId = need(request.requestId, "requestId");
      const state = await run(actions.readPersonalAgent, undefined);
      const found = state.inbox.find((entry) => entry.id === requestId);
      if (found === undefined) throw new Error("No request to the agent has that id.");
      const decided = await run(agent.decide, {
        requestId,
        decision: fwaiAcceptDecision(found, request.text, request.proposedAction),
      });
      return {
        type: "ok",
        result: {
          action: "relay_personal_agent",
          ...(decided === undefined ? {} : { request: decided }),
        },
      };
    }
    case "decide": {
      const decided = await run(agent.decide, {
        requestId: need(request.requestId, "requestId"),
        decision: need(request.decision, "decision"),
      });
      return {
        type: "ok",
        result: {
          action: "relay_personal_agent",
          ...(decided === undefined ? {} : { request: decided }),
        },
      };
    }
    case "cancel": {
      const cancelled = await run(agent.cancel, need(request.requestId, "requestId"));
      return {
        type: "ok",
        result: {
          action: "relay_personal_agent",
          ...(cancelled === undefined ? {} : { request: cancelled }),
        },
      };
    }
    case "block":
    case "unblock": {
      await run(agent.setBlocked, {
        accountId: need(request.accountId, "accountId"),
        blocked: request.operation === "block",
      });
      const state = await run(actions.readPersonalAgent, undefined);
      return { type: "ok", result: { action: "relay_personal_agent", blocked: state.blocked } };
    }
  }
}

/**
 * What the approval card sends: the agent's draft and proposed action, a decline or work already
 * done becoming an answer. A tool's `proposedAction` replaces the action as an edit on the card.
 */
export function fwaiAcceptDecision(
  request: AgentRequest,
  text: string | undefined,
  proposedAction: PersonalAgentRequest["proposedAction"],
): AgentDecision {
  const body = (text ?? request.proposal?.draft ?? "").trim();
  if (proposedAction === undefined && request.proposal === null && body === "") {
    throw new Error("The agent has not proposed anything yet; give `text` or `proposedAction`.");
  }
  const decision: AgentDecision =
    proposedAction === undefined
      ? acceptDecision(request, body)
      : proposedAction.kind === "forward"
        ? { decision: "forward", toAccountId: proposedAction.toAccountId, text: body }
        : { decision: "accept", action: proposedAction, text: body };
  // Actions run on the agent's environment carry no reply, as the card hides its box for them.
  const needsText =
    decision.decision === "forward" ||
    (decision.decision === "accept" &&
      !agentActionNeedsEnvironment(decision.action) &&
      decision.action.kind !== "decline");
  if (needsText && body === "") {
    throw new Error("The agent has not drafted a reply yet; give `text`.");
  }
  if (decision.decision === "forward" && body.length > AGENT_REQUEST_BODY_MAX_LENGTH) {
    throw new Error(
      `A forward's \`text\` is a new request: at most ${AGENT_REQUEST_BODY_MAX_LENGTH} characters.`,
    );
  }
  return decision;
}
