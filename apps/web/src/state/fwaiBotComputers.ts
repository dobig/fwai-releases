// fwai: the account's computers besides this one, for turning fwai Bot on and inviting to.
import {
  createFwaiBotComputersAtoms,
  knowsEveryComputer,
  needsComputersRead,
} from "@t3tools/client-runtime/fwai/guides/fwaiBotComputers";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";

import { environmentCatalog } from "../connection/catalog";
import { hasNoLocalEnvironment } from "../fwai/generalMode/useModeChosen";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentPresentations } from "./presentation";
import { primaryEnvironmentIdAtom } from "./primaryEnvironment";
import { relayEnvironmentDiscovery } from "./relay";

export const fwaiBotComputers = createFwaiBotComputersAtoms({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  presentationsAtom: environmentPresentations.presentationsAtom,
  providersByEnvironmentAtom: environmentPresentations.providersByEnvironmentAtom,
  hereAtom: primaryEnvironmentIdAtom,
  needsOne: hasNoLocalEnvironment,
});

/** Whether this client has every computer the relay lists for the account. */
export async function knowsEveryAccountComputer(): Promise<boolean> {
  const { refresh, stateValueAtom } = relayEnvironmentDiscovery;
  if (needsComputersRead(appAtomRegistry.get(stateValueAtom))) {
    await runAtomCommand(appAtomRegistry, refresh, undefined, { reportFailure: false });
  }
  return knowsEveryComputer(
    appAtomRegistry.get(stateValueAtom),
    new Set<string>(appAtomRegistry.get(environmentPresentations.presentationsAtom).keys()),
  );
}

/**
 * The account has computers but this client was given none: their own apps may turn it on, and here
 * the user could not. Not known counts as so.
 */
export const hasOnlyUnaddedComputers = async (): Promise<boolean> =>
  appAtomRegistry.get(fwaiBotComputers.othersAtom).length === 0 &&
  !(await knowsEveryAccountComputer());
