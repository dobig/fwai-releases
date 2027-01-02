// fwai: whether one of the account's computers may still turn fwai Bot on by itself.
import {
  createFwaiBotComputersAtoms,
  knowsEveryComputer,
  needsComputersRead,
} from "@t3tools/client-runtime/fwai/guides/fwaiBotComputers";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { Atom } from "effect/reactivity";

import { environmentCatalog } from "../connection/catalog";
import { appAtomRegistry } from "./atom-registry";
import { environmentPresentations } from "./presentation";
import { relayEnvironmentDiscovery } from "./relay";

export const fwaiBotComputers = createFwaiBotComputersAtoms({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  presentationsAtom: environmentPresentations.presentationsAtom,
  providersByEnvironmentAtom: environmentPresentations.providersByEnvironmentAtom,
  hereAtom: Atom.make(null),
  needsOne: () => true,
});

/** Whether this client has every computer the relay lists for the account. */
async function knowsEveryAccountComputer(): Promise<boolean> {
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
