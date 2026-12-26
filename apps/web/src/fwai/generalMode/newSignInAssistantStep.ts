// When general mode turns the personal assistant on after a new sign-in, and with which Claude.
import { EnvironmentRpcUnavailableError, isRpcClientError } from "@t3tools/client-runtime/rpc";
import {
  chooseAgentModel,
  PERSONAL_AGENT_CONFINES_READS_DRIVERS,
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
  type PersonalAgentState,
  type ServerProvider,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import { isLinkedToConfiguredRelay } from "../../cloud/linkedRelay";

const isClaude = (provider: ServerProvider) =>
  PERSONAL_AGENT_CONFINES_READS_DRIVERS.has(provider.driver);

/** The environment checks the rest itself when asked, on an answer newer than this one. */
const mayRun = (provider: ServerProvider) =>
  provider.enabled &&
  (provider.installed || provider.status === "warning") &&
  provider.models.length > 0;

/**
 * How every Claude that may run stands, null without one. It changes only when asking the
 * environment again may get another answer, not with each check.
 */
export function claudeStanding(
  providers: ReadonlyArray<ServerProvider> | undefined,
): string | null {
  const claudes = providers?.filter((provider) => isClaude(provider) && mayRun(provider)) ?? [];
  if (claudes.length === 0) return null;
  return JSON.stringify(
    claudes.map(({ instanceId, installed, status, auth }) => [
      instanceId,
      installed,
      status,
      auth.status,
    ]),
  );
}

/**
 * Every Claude that may run, each with the model turning it on by hand would pick. The one by hand
 * would use comes first, a signed-in one before others; the environment takes the first that runs.
 */
export function claudeModelSelections(
  providers: ReadonlyArray<ServerProvider>,
  state: Pick<PersonalAgentState, "providerInstanceId" | "modelSelection">,
): ReadonlyArray<ModelSelection> {
  const candidates = providers.filter((provider) => isClaude(provider) && mayRun(provider));
  const ready = candidates.filter((provider) => provider.status === "ready");
  const choose = (among: ReadonlyArray<ServerProvider>) =>
    chooseAgentModel(among, { instanceId: null, model: null }, state);
  const first = choose(ready.length > 0 ? ready : candidates).provider;
  return [...new Set([...(first ? [first] : []), ...ready, ...candidates])].flatMap((provider) => {
    const { model } = choose([provider]);
    return model === undefined ? [] : [{ instanceId: provider.instanceId, model }];
  });
}

/** `coming`: it may still turn on by itself. `otherAccount`: on, but not for this account. */
export type GatewayProgress = "coming" | "on" | "otherAccount" | "off";

export function gatewayProgress(input: {
  /** This session may not manage providers: nothing turns the Gateway on from here. */
  readonly denied: boolean;
  /** The new sign-in's Gateway step is not over, or its request is still under way. */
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
 * `coming`: not linked yet, which a failed attempt does not change: the next launch tries again, or
 * the owner links it. `never`: no link to this account unless the owner makes one by hand.
 */
export type LinkProgress = "coming" | "linked" | "never";

export function linkProgress(input: {
  /** Null while loading. */
  readonly link: EnvironmentCloudLinkStateResult | null;
  readonly accountId: string;
  /** This client links the environment by itself (ConnectAutoEnableCoordinator). */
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
  readonly mode: "unchosen" | "general" | "professional";
  /** The environment is someone else's, or this session may not change the agent. */
  readonly denied: boolean;
  /** The connection is up and may turn the agent on. */
  readonly canTurnOn: boolean;
  readonly gateway: GatewayProgress;
  readonly routesClaude: boolean;
  readonly link: LinkProgress;
  /** The environment lists a Claude that may run. */
  readonly hasClaude: boolean;
}): "wait" | "finish" | "turnOn" {
  if (input.mode === "professional" || input.denied) return "finish";
  if (input.mode === "unchosen" || !input.canTurnOn) return "wait";
  if (input.link === "never") return "finish";
  if (input.link === "coming" || input.gateway === "coming") return "wait";
  // That Claude would run on another account's plan.
  if (input.gateway === "otherAccount" && input.routesClaude) return "finish";
  // One set up later still turns it on.
  return input.hasClaude ? "turnOn" : "wait";
}

const isPersonalAgentError = Schema.is(PersonalAgentError);

/** The environment checked its Claudes and none can run now, so nothing was turned on. */
export function foundNoClaude(result: AtomCommandResult<unknown, unknown>): boolean {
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
