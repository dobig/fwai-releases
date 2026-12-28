// fwai: what the account's computers say about fwai Bot turning itself on: whether one may still do
// it, and whether the Bot was on before the relay began to remember who turned it off.
import type { EnvironmentId, PersonalAgentState, ServerProvider } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";

import { isSharedEnvironmentEntry } from "../../connection/catalog.ts";
import type { EnvironmentPresentation } from "../../connection/presentation.ts";
import type { RelayEnvironmentDiscoveryState } from "../../relay/discovery.ts";
import {
  isAgentProviderReady,
  PERSONAL_AGENT_READ_ONLY_DRIVERS,
} from "../../sharing/personalAgent.ts";
import type { EnvironmentCatalogState } from "../../state/connections.ts";
import type { AtomCommandResult } from "../../state/runtime.ts";

type Phase = EnvironmentPresentation["connection"]["phase"];

/** The Bot was on there: a turned-off one leaves its conversation and provider behind. */
export const wasFwaiBotOn = (
  state: Pick<PersonalAgentState, "threadId" | "providerInstanceId">,
): boolean => state.threadId !== null || state.providerInstanceId !== null;

/** One the computer could turn it on with by itself, or has not looked for yet. */
const mayRunByItself = (provider: ServerProvider): boolean =>
  provider.enabled &&
  provider.models.length > 0 &&
  PERSONAL_AGENT_READ_ONLY_DRIVERS.has(provider.driver) &&
  (provider.installed ? isAgentProviderReady(provider) : provider.status === "warning");

export interface FwaiBotOwnComputer {
  readonly phase: Phase;
  /**
   * The desktop app runs its server, so the app is open and turns the Bot on. A server without the
   * app, such as one on a remote machine, has nobody to do it; null until it says which it is.
   */
  readonly hasApp: boolean | null;
  /** Undefined until it lists them. */
  readonly providers: ReadonlyArray<ServerProvider> | undefined;
}

/** Whether one of these computers, each in its own app, may still turn the Bot on. */
export function mayTurnOnElsewhere(
  computers: ReadonlyArray<FwaiBotOwnComputer>,
  /** A client that runs on no computer itself waits for one of them to be there. */
  options: { readonly needsOne: boolean },
): boolean {
  if (options.needsOne && computers.length > 0) {
    if (computers.every(({ phase }) => phase !== "connected")) return true;
  }
  return computers.some(({ phase, hasApp, providers }) => {
    if (phase === "connecting") return true;
    if (phase !== "connected" || hasApp === false) return false;
    return hasApp === null || providers === undefined || providers.some(mayRunByItself);
  });
}

export function createFwaiBotComputersAtoms(input: {
  readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  readonly presentationsAtom: Atom.Atom<ReadonlyMap<EnvironmentId, EnvironmentPresentation>>;
  readonly providersByEnvironmentAtom: Atom.Atom<
    ReadonlyMap<EnvironmentId, ReadonlyArray<ServerProvider>>
  >;
  /** The computer this client turns it on for; null where it has none. */
  readonly hereAtom: Atom.Atom<EnvironmentId | null>;
  readonly needsOne: () => boolean;
}) {
  const othersAtom = Atom.make((get) => {
    const here = get(input.hereAtom);
    return [...get(input.presentationsAtom)]
      .filter(([id, { entry }]) => id !== here && !isSharedEnvironmentEntry(entry))
      .map(([environmentId, { connection, serverConfig }]) => ({
        environmentId,
        phase: connection.phase,
        hasApp:
          serverConfig === null
            ? null
            : serverConfig.environment.capabilities.serverSelfUpdate === "desktop-managed",
      }));
  });
  return {
    othersAtom,
    /** Null while the computers are still being connected to; else which can be asked, as text. */
    othersToAskAtom: Atom.make((get) => {
      const others = get(othersAtom);
      if (!get(input.catalogValueAtom).isReady) return null;
      if (others.some(({ phase }) => phase === "connecting")) return null;
      return JSON.stringify(
        others.map(({ environmentId, phase }) => [environmentId, phase === "connected"]),
      );
    }),
    mayTurnOnElsewhereAtom: Atom.make((get) => {
      if (!get(input.catalogValueAtom).isReady) return true;
      const providers = get(input.providersByEnvironmentAtom);
      return mayTurnOnElsewhere(
        get(othersAtom).map(({ environmentId, phase, hasApp }) => ({
          phase,
          hasApp,
          providers: providers.get(environmentId),
        })),
        { needsOne: input.needsOne() },
      );
    }),
  };
}

/** Whether this client has every computer of the account; false also when the relay did not say. */
export const knowsEveryComputer = (
  account: Pick<RelayEnvironmentDiscoveryState, "listed" | "offline" | "error" | "environments">,
  known: ReadonlySet<string>,
): boolean =>
  account.listed &&
  !account.offline &&
  Option.isNone(account.error) &&
  [...account.environments.keys()].every((environmentId) => known.has(environmentId));

/** Whether the relay's list has to be read again to answer that. Offline, reading ends at once. */
export const needsComputersRead = (
  account: Pick<RelayEnvironmentDiscoveryState, "listed" | "offline" | "error">,
): boolean => !account.listed || account.offline || Option.isSome(account.error);

/**
 * Asks the account's other computers. `wasOn` settles it; `unseen` means one could not be asked,
 * so nobody can say that its owner never turned the Bot off there.
 */
export async function askOtherComputers(ports: {
  readonly others: () => ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly phase: Phase;
  }>;
  readonly knowsEvery: () => Promise<boolean>;
  readonly getState: (
    environmentId: EnvironmentId,
  ) => Promise<AtomCommandResult<PersonalAgentState, unknown>>;
}): Promise<"neverOn" | "wasOn" | "unseen"> {
  const others = ports.others();
  const [every, ...answers] = await Promise.all([
    ports.knowsEvery(),
    ...others.map(async ({ environmentId, phase }) => {
      if (phase !== "connected") return "unseen";
      const result = await ports.getState(environmentId);
      if (result._tag !== "Success") return "unseen";
      return wasFwaiBotOn(result.value) ? "wasOn" : "neverOn";
    }),
  ]);
  if (answers.includes("wasOn")) return "wasOn";
  return !every || answers.includes("unseen") ? "unseen" : "neverOn";
}
