// fwai: the invite's button. It turns fwai Bot on as its settings do, with the same checks and the
// same choice of model, or says what has to be set up first.
import type {
  EnvironmentId,
  ModelSelection,
  PersonalAgentState,
  ServerProvider,
} from "@t3tools/contracts";
import { type Msg, msg } from "gt-i18n";

import {
  chooseAgentModel,
  mayRunAgent,
  PERSONAL_AGENT_CODEX_READS,
  PERSONAL_AGENT_CONFINES_READS_DRIVERS,
} from "../../sharing/personalAgent.ts";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "../../state/runtime.ts";

/** What stands in the way and is set up elsewhere in the app. */
export type FwaiBotObstacle =
  | "signedOut"
  | "noComputer"
  | "severalComputers"
  | "offline"
  | "notAllowed"
  | "notLinked"
  | "noProvider";

export type TurnOnFwaiBotOutcome =
  | { readonly _tag: "On" }
  | { readonly _tag: "SetUp"; readonly obstacle: FwaiBotObstacle }
  /** `error` is null when there is nothing to say but that it failed. */
  | { readonly _tag: "Failed"; readonly error: unknown };

export interface FwaiBotComputer {
  readonly environmentId: EnvironmentId;
  readonly connected: boolean;
  /** This session may not change the agent there. */
  readonly denied: boolean;
}

export interface TurnOnFwaiBotPorts {
  readonly signedIn: () => boolean;
  /** The account's own computers, never one somebody shared. */
  readonly computers: () => ReadonlyArray<FwaiBotComputer>;
  /** The computer this client runs on; null on a phone and in a browser elsewhere. */
  readonly here: () => EnvironmentId | null;
  readonly providers: (environmentId: EnvironmentId) => ReadonlyArray<ServerProvider>;
  /** Reads from the relay who has the agent. */
  readonly refresh: () => Promise<unknown>;
  readonly isOn: () => boolean;
  readonly getState: (
    environmentId: EnvironmentId,
  ) => Promise<AtomCommandResult<PersonalAgentState, unknown>>;
  readonly enable: (
    environmentId: EnvironmentId,
    modelSelection: ModelSelection,
  ) => Promise<AtomCommandResult<PersonalAgentState, unknown>>;
}

const setUp = (obstacle: FwaiBotObstacle): TurnOnFwaiBotOutcome => ({ _tag: "SetUp", obstacle });

const failed = (result: AtomCommandResult<unknown, unknown>): TurnOnFwaiBotOutcome => ({
  _tag: "Failed",
  error:
    result._tag === "Success" || isAtomCommandInterrupted(result)
      ? null
      : squashAtomCommandFailure(result),
});

/** It runs on one computer. With several and none of them this one, that choice is the user's. */
function computerFor(ports: Pick<TurnOnFwaiBotPorts, "computers" | "here">) {
  const computers = ports.computers();
  const here = ports.here();
  return (
    computers.find(({ environmentId }) => environmentId === here) ??
    (computers.length === 1 ? computers[0] : undefined)
  );
}

const choiceOn = (
  ports: Pick<TurnOnFwaiBotPorts, "providers">,
  environmentId: EnvironmentId,
  state: PersonalAgentState | null,
) =>
  chooseAgentModel(
    ports.providers(environmentId).filter(mayRunAgent),
    { instanceId: null, model: null },
    state,
  );

/** What the user has to know before the button turns it on with the provider it would use now. */
export async function fwaiBotInviteNote(
  ports: Pick<TurnOnFwaiBotPorts, "computers" | "here" | "providers" | "getState">,
): Promise<string | null> {
  const computer = computerFor(ports);
  if (computer === undefined || !computer.connected || computer.denied) return null;
  const { environmentId } = computer;
  const current = await ports.getState(environmentId);
  const state = current._tag === "Success" ? current.value : null;
  const { provider } = choiceOn(ports, environmentId, state);
  return provider === undefined || PERSONAL_AGENT_CONFINES_READS_DRIVERS.has(provider.driver)
    ? null
    : PERSONAL_AGENT_CODEX_READS;
}

export async function turnOnFwaiBot(ports: TurnOnFwaiBotPorts): Promise<TurnOnFwaiBotOutcome> {
  if (!ports.signedIn()) return setUp("signedOut");
  // Turned on elsewhere since the guide came up: turning it on here would move it.
  await ports.refresh();
  if (ports.isOn()) return { _tag: "On" };

  const computer = computerFor(ports);
  if (computer === undefined) {
    return setUp(ports.computers().length === 0 ? "noComputer" : "severalComputers");
  }
  if (!computer.connected) return setUp("offline");
  if (computer.denied) return setUp("notAllowed");

  const { environmentId } = computer;
  const current = await ports.getState(environmentId);
  if (current._tag === "Failure") return failed(current);
  if (!current.value.relayLinked) return setUp("notLinked");
  const { provider, model } = choiceOn(ports, environmentId, current.value);
  if (provider === undefined || model === undefined) return setUp("noProvider");

  const result = await ports.enable(environmentId, { instanceId: provider.instanceId, model });
  await ports.refresh();
  return result._tag === "Success" && result.value.enabled ? { _tag: "On" } : failed(result);
}

/** Said where the button led instead: what to do there. */
export const FWAI_BOT_SET_UP_FIRST: Readonly<Record<FwaiBotObstacle, string | Msg>> = {
  signedOut: msg("Sign in to use fwai Bot"),
  noComputer: msg("Connect a computer for fwai Bot to run on first."),
  severalComputers: msg("Choose the computer fwai Bot runs on, then turn it on there."),
  offline: msg(
    "Your computer is not connected. Connect it, then turn fwai Bot on in its settings.",
  ),
  notAllowed: msg(
    "This device may not turn fwai Bot on for your computer. Turn it on from the computer itself.",
  ),
  notLinked: msg(
    "Turn on fwai Connect on your computer first, then turn fwai Bot on in its settings.",
  ),
  noProvider: msg(
    "Set up Claude or Codex on your computer first, then turn fwai Bot on in its settings.",
  ),
};
export const FWAI_BOT_TURN_ON_FAILED = msg("Could not turn fwai Bot on. Try again.");
