// When fwai Bot turns on by itself, and with which provider.
import type { fwaiBotStanding } from "@t3tools/client-runtime/fwai/guides/fwaiBotInvite";
import { EnvironmentRpcUnavailableError, isRpcClientError } from "@t3tools/client-runtime/rpc";
import {
  defaultAgentModel,
  isAgentProviderReady,
  PERSONAL_AGENT_CONFINES_READS_DRIVERS,
  PERSONAL_AGENT_READ_ONLY_DRIVERS,
} from "@t3tools/client-runtime/sharing/personal-agent";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  type EnvironmentCloudLinkStateResult,
  type FwaiGatewayConnectionState,
  type ModelSelection,
  PersonalAgentError,
  type ServerProvider,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import { isLinkedToConfiguredRelay } from "../../cloud/linkedRelay";

/** The environment checks the rest itself when asked, on an answer newer than this one. */
const mayRun = (provider: ServerProvider) =>
  provider.enabled &&
  PERSONAL_AGENT_READ_ONLY_DRIVERS.has(provider.driver) &&
  (provider.installed || provider.status === "warning") &&
  provider.models.length > 0;

/** The providers fwai Bot may turn on with; not those that would run on another account's plan. */
export const automaticProviders = (
  providers: ReadonlyArray<ServerProvider>,
  gateway: GatewayProgress,
  routes: { readonly claude: boolean; readonly codex: boolean },
): ReadonlyArray<ServerProvider> =>
  providers.filter(
    (provider) =>
      mayRun(provider) &&
      !(
        gateway === "otherAccount" &&
        (provider.driver === "claudeAgent" ? routes.claude : routes.codex)
      ),
  );

/**
 * How every provider that may run stands, null without one. It changes only when asking the
 * environment again may get another answer, not with each check.
 */
export const providerStanding = (providers: ReadonlyArray<ServerProvider>): string | null =>
  providers.length === 0
    ? null
    : JSON.stringify(
        providers.map(({ instanceId, installed, status, auth }) => [
          instanceId,
          installed,
          status,
          auth.status,
        ]),
      );

/**
 * Each provider on its default model, Claude before Codex and a ready one before others of its
 * kind. The environment checks them in turn and takes the first that runs, so a Claude still being
 * looked for is waited for, not passed over.
 */
export function agentModelSelections(
  providers: ReadonlyArray<ServerProvider>,
): ReadonlyArray<ModelSelection> {
  const rank = (provider: ServerProvider) =>
    (PERSONAL_AGENT_CONFINES_READS_DRIVERS.has(provider.driver) ? 0 : 2) +
    (isAgentProviderReady(provider) ? 0 : 1);
  return providers
    .toSorted((left, right) => rank(left) - rank(right))
    .flatMap((provider) => {
      const model = defaultAgentModel(provider);
      return model === undefined ? [] : [{ instanceId: provider.instanceId, model }];
    });
}

/** `coming`: it may still turn on by itself. `otherAccount`: on, but not for this account. */
export type GatewayProgress = "coming" | "on" | "otherAccount" | "off";

export function gatewayProgress(input: {
  /** This session may not manage providers: nothing turns the Gateway on from here. */
  readonly denied: boolean;
  /** A new sign-in's Gateway step is not over, or its request is still under way. */
  readonly turningOn: boolean;
  /** Null until the environment's state arrives. */
  readonly state: FwaiGatewayConnectionState | null;
  readonly routing: boolean;
  readonly username: string;
}): GatewayProgress {
  const { state } = input;
  if (input.denied) return "off";
  if (input.turningOn || state === null || state.status === "pending") return "coming";
  if (state.status !== "connected") return "off";
  if (state.username !== null && state.username !== input.username) return "otherAccount";
  return input.routing ? "on" : "off";
}

/**
 * `coming`: this launch may still link it. `never`: no link to this account unless the owner makes
 * one by hand, or the next launch, after an attempt that failed.
 */
export type LinkProgress = "coming" | "linked" | "never";

export function linkProgress(input: {
  /** Null while loading. */
  readonly link: EnvironmentCloudLinkStateResult | null;
  readonly accountId: string;
  /** This client links it by itself (ConnectAutoEnableCoordinator), and has not failed to. */
  readonly linksItself: boolean;
}): LinkProgress {
  const { link } = input;
  if (link === null) return "coming";
  if (link.linkRevoked === true) return "never";
  if (link.linked && isLinkedToConfiguredRelay(link)) {
    // Nothing moves a link the last account left behind.
    return link.cloudUserId === input.accountId ? "linked" : "never";
  }
  return input.linksItself ? "coming" : "never";
}

export function newSignInAssistantStep(input: {
  /** What the relay and this client's threads say of the account's fwai Bot. */
  readonly standing: ReturnType<typeof fwaiBotStanding>;
  /** Colleagues asked it something, so the account had one, whoever turned it off. */
  readonly wasAsked: boolean;
  /** First run is over: with it goes the choice of the mode. */
  readonly modeChosen: boolean;
  /** The account's other computers are connected to, or known to be away. */
  readonly othersSettled: boolean;
  /** The environment is someone else's, or this session may not change the agent. */
  readonly denied: boolean;
  /** The connection is up and may turn the agent on. */
  readonly canTurnOn: boolean;
  readonly gateway: GatewayProgress;
  readonly link: LinkProgress;
  /** Whether it lists a provider the Bot may turn on with; null until it lists its providers. */
  readonly hasProvider: boolean | null;
}): "wait" | "never" | "noProvider" | "turnOn" {
  if (input.standing === "settled" || input.wasAsked || input.denied) return "never";
  if (input.standing === "unknown" || !input.modeChosen || !input.canTurnOn) return "wait";
  if (input.link === "never") return "never";
  if (input.link === "coming" || input.gateway === "coming") return "wait";
  if (input.hasProvider === null || !input.othersSettled) return "wait";
  // One set up later still turns it on.
  return input.hasProvider ? "turnOn" : "noProvider";
}

const isPersonalAgentError = Schema.is(PersonalAgentError);

/** The environment checked those offered and none can run now, so nothing was turned on. */
export function foundNoProvider(result: AtomCommandResult<unknown, unknown>): boolean {
  if (result._tag === "Success" || isAtomCommandInterrupted(result)) return false;
  const error = squashAtomCommandFailure(result);
  return isPersonalAgentError(error) && error.reason === "invalid";
}

const isUnavailable = Schema.is(EnvironmentRpcUnavailableError);

/**
 * The environment or the relay was out of reach, so it is worth asking again. Anything else is an
 * answer, a refusal by a server too old to know the request included.
 */
export function isUnanswered(result: AtomCommandResult<unknown, unknown>): boolean {
  if (result._tag === "Success") return false;
  if (isAtomCommandInterrupted(result)) return true;
  const error = squashAtomCommandFailure(result);
  if (isPersonalAgentError(error)) return error.reason === "relay_unavailable";
  return (
    isUnavailable(error) || (isRpcClientError(error) && error.reason._tag !== "RpcClientDefect")
  );
}
