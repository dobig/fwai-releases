import { AgentRequestId, type AgentProposal } from "@t3tools/contracts";
import type {
  RelayAgentClaimRequest,
  RelayAgentClaimResponse,
  RelayAgentColleaguesResponse,
  RelayAgentCreateRequest,
  RelayAgentCreateResponse,
  RelayAgentEnableRequest,
  RelayAgentPriorRequestsResponse,
  RelayAgentExecutionRequest,
  RelayAgentRuleDecisionRequest,
  RelayAgentRecordResponse,
  RelayAgentRequestResponse,
  RelayAgentSyncResponse,
} from "@t3tools/contracts/relay";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import {
  readRelayConnection,
  RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
  RELAY_URL_SECRET,
} from "../cloud/config.ts";
import { makeFwaiRelayEnvironmentClient } from "../relay/fwaiRelayEnvironmentClient.ts";

/**
 * This environment's side of the personal agent inbox (#22), spoken with the environment
 * credential. Every call yields null while fwai Connect is not linked or cannot be reached.
 */
export class PersonalAgentRelay extends Context.Service<
  PersonalAgentRelay,
  {
    readonly setAgent: (
      request: RelayAgentEnableRequest,
    ) => Effect.Effect<RelayAgentRecordResponse | null>;
    /** Null also from a relay too old to claim, which must never fall back to `setAgent`. */
    readonly claimAgent: (
      request: RelayAgentClaimRequest,
    ) => Effect.Effect<RelayAgentClaimResponse | null>;
    readonly create: (
      request: RelayAgentCreateRequest,
    ) => Effect.Effect<RelayAgentCreateResponse | null>;
    /**
     * `unlinked` when this environment has no link, or the relay refuses the one it has: the
     * agent is not here then. Null says nothing about it.
     */
    readonly sync: Effect.Effect<RelayAgentSyncResponse | "unlinked" | null>;
    readonly colleagues: Effect.Effect<RelayAgentColleaguesResponse | null>;
    /** The same sender's earlier, settled requests before `id`; the relay picks them. */
    readonly prior: (id: string) => Effect.Effect<RelayAgentPriorRequestsResponse | null>;
    readonly propose: (
      id: string,
      proposal: AgentProposal,
    ) => Effect.Effect<RelayAgentRequestResponse | null>;
    readonly reportExecution: (
      id: string,
      report: RelayAgentExecutionRequest,
    ) => Effect.Effect<RelayAgentRequestResponse | null>;
    /** Accepts for the owner what their grants set to auto (#45). */
    readonly decideByRules: (
      id: string,
      decision: RelayAgentRuleDecisionRequest,
    ) => Effect.Effect<RelayAgentRequestResponse | null>;
  }
>()("t3/personalAgent/PersonalAgentRelay") {}

export const layer = Layer.effect(
  PersonalAgentRelay,
  Effect.gen(function* () {
    const secrets = yield* ServerSecretStore.ServerSecretStore;
    const client = readRelayConnection.pipe(
      Effect.flatMap((connection) =>
        connection === null ? Effect.succeed(null) : makeFwaiRelayEnvironmentClient(connection),
      ),
      Effect.provideService(ServerSecretStore.ServerSecretStore, secrets),
    );
    /** `readRelayConnection`, except that secrets it cannot read fail instead of being no link. */
    const readLink = Effect.all([
      secrets.get(RELAY_URL_SECRET),
      secrets.get(RELAY_ENVIRONMENT_CREDENTIAL_SECRET),
    ]).pipe(
      Effect.map((values) => {
        const [url, environmentCredential] = values.map((value) =>
          Option.isSome(value) ? new TextDecoder().decode(value.value) : "",
        );
        return url && environmentCredential ? { url, environmentCredential } : null;
      }),
    );
    const guarded = <A, E>(operation: string, run: Effect.Effect<A, E>): Effect.Effect<A | null> =>
      run.pipe(
        Effect.timeout("15 seconds"),
        Effect.catchCause((cause) =>
          Effect.logWarning("fwai Connect did not take a personal agent call", {
            operation,
            cause,
          }).pipe(Effect.as(null)),
        ),
      );
    const call = <A, E>(
      operation: string,
      run: (relay: NonNullable<Effect.Success<typeof client>>) => Effect.Effect<A, E>,
    ): Effect.Effect<A | null> =>
      guarded(
        operation,
        client.pipe(
          Effect.flatMap((relay) => (relay === null ? Effect.succeed(null) : run(relay))),
        ),
      );
    return PersonalAgentRelay.of({
      setAgent: Effect.fn("PersonalAgentRelay.setAgent")((payload) =>
        call("setAgent", (relay) => relay.fwaiPersonalAgent.setAgentEnvironment({ payload })),
      ),
      claimAgent: Effect.fn("PersonalAgentRelay.claimAgent")((payload) =>
        call("claimAgent", (relay) => relay.fwaiPersonalAgent.claimAgentEnvironment({ payload })),
      ),
      create: Effect.fn("PersonalAgentRelay.create")((payload) =>
        call("create", (relay) => relay.fwaiPersonalAgent.createAgentRequest({ payload })),
      ),
      sync: guarded(
        "sync",
        Effect.gen(function* () {
          const connection = yield* readLink;
          if (connection === null) return "unlinked" as const;
          const relay = yield* makeFwaiRelayEnvironmentClient(connection);
          return yield* relay.fwaiPersonalAgent.syncAgentRequests().pipe(
            Effect.catchTags({
              // Linked again while the relay was answering: that was about the old credential.
              RelayAuthInvalidError: () =>
                readLink.pipe(
                  Effect.map((current) =>
                    current?.environmentCredential === connection.environmentCredential
                      ? ("unlinked" as const)
                      : null,
                  ),
                ),
            }),
          );
        }),
      ).pipe(Effect.withSpan("PersonalAgentRelay.sync")),
      colleagues: call("colleagues", (relay) => relay.fwaiPersonalAgent.listAgentColleagues()).pipe(
        Effect.withSpan("PersonalAgentRelay.colleagues"),
      ),
      prior: Effect.fn("PersonalAgentRelay.prior")((id) =>
        call("prior", (relay) =>
          relay.fwaiPersonalAgent.listPriorAgentRequests({
            params: { id: AgentRequestId.make(id) },
          }),
        ),
      ),
      propose: Effect.fn("PersonalAgentRelay.propose")((id, proposal) =>
        call("propose", (relay) =>
          relay.fwaiPersonalAgent.proposeAgentRequest({
            params: { id: AgentRequestId.make(id) },
            payload: { proposal },
          }),
        ),
      ),
      decideByRules: Effect.fn("PersonalAgentRelay.decideByRules")((id, payload) =>
        call("decideByRules", (relay) =>
          relay.fwaiPersonalAgent.decideAgentRequestByRules({
            params: { id: AgentRequestId.make(id) },
            payload,
          }),
        ),
      ),
      reportExecution: Effect.fn("PersonalAgentRelay.reportExecution")((id, payload) =>
        call("reportExecution", (relay) =>
          relay.fwaiPersonalAgent.reportAgentExecution({
            params: { id: AgentRequestId.make(id) },
            payload,
          }),
        ),
      ),
    });
  }),
);
