import { EnvironmentId, type ServerSettings } from "@t3tools/contracts";
import type { Atom, AtomRegistry } from "effect/reactivity";

import { RelayConnectionRegistration } from "../connection/catalog.ts";
import { RelayConnectionTarget } from "../connection/model.ts";
import type { RelayEnvironmentDiscoveryState } from "../relay/discovery.ts";
import type { EnvironmentCatalogState } from "../state/connections.ts";
import { type AtomCommand, runAtomCommand, squashAtomCommandFailure } from "../state/runtime.ts";
import type { FwaiCloudEnvironmentClientHooks } from "./fwaiCloudEnvironment.ts";

/** The atoms each app already has; web and mobile pass their own. */
export interface FwaiCloudEnvironmentClientAtoms {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  readonly register: AtomCommand<RelayConnectionRegistration, unknown, unknown>;
  readonly remove: AtomCommand<EnvironmentId, unknown, unknown>;
  readonly discoveryStateAtom: Atom.Atom<RelayEnvironmentDiscoveryState>;
  readonly refreshDiscovery: AtomCommand<void, unknown, unknown>;
  readonly connectedEnvironmentIdsAtom: Atom.Atom<ReadonlyArray<EnvironmentId>>;
  readonly settingsValueAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<Pick<ServerSettings, "fwaiGatewayEnabled"> | null>;
  readonly gatewayConnect: AtomCommand<
    { readonly environmentId: EnvironmentId; readonly input: {} },
    { readonly userCode: string },
    unknown
  >;
  readonly updateSettings: AtomCommand<
    {
      readonly environmentId: EnvironmentId;
      readonly input: { readonly patch: { readonly fwaiGatewayEnabled: boolean } };
    },
    unknown,
    unknown
  >;
  /** Approves an environment's fwai Gateway sign-in with the app's account. */
  readonly approveDeviceCode: (userCode: string) => Promise<void>;
  /** Whether the signed-in account has usable allowance on fwai Gateway; omitted assumes yes. */
  readonly hasGatewayQuota?: () => Promise<boolean>;
  readonly settingsWaitMs?: number;
}

const SETTINGS_WAIT_MS = 60_000;
const SETTINGS_POLL_MS = 500;

/** What the cloud environment switch does with this client's environments. */
export function createFwaiCloudEnvironmentClientHooks(
  atoms: FwaiCloudEnvironmentClientAtoms,
): FwaiCloudEnvironmentClientHooks {
  const { registry } = atoms;
  const run = async <W, A>(command: AtomCommand<W, A, unknown>, input: W): Promise<A> => {
    const result = await runAtomCommand(registry, command, input, {
      reportFailure: false,
      reportDefect: true,
    });
    if (result._tag === "Failure") throw squashAtomCommandFailure(result);
    return result.value;
  };
  let mounted = false;
  // Kept mounted from first use, so reads between polls see live values, not an initial one.
  const mount = () => {
    if (mounted) return;
    mounted = true;
    registry.mount(atoms.discoveryStateAtom);
    registry.mount(atoms.catalogValueAtom);
    registry.mount(atoms.connectedEnvironmentIdsAtom);
  };
  const id = (environmentId: string) => EnvironmentId.make(environmentId);

  return {
    isSaved: (environmentId) => {
      mount();
      return registry.get(atoms.catalogValueAtom).entries.has(id(environmentId));
    },
    discover: async (environmentId) => {
      mount();
      await runAtomCommand(registry, atoms.refreshDiscovery, undefined, { reportFailure: false });
      return registry.get(atoms.discoveryStateAtom).environments.has(environmentId);
    },
    register: async (environmentId, label) => {
      await run(
        atoms.register,
        new RelayConnectionRegistration({
          target: new RelayConnectionTarget({ environmentId: id(environmentId), label }),
        }),
      );
    },
    isConnected: (environmentId) => {
      mount();
      return registry.get(atoms.connectedEnvironmentIdsAtom).includes(id(environmentId));
    },
    enableGatewayRouting: async (environmentId) => {
      const environment = id(environmentId);
      const settingsAtom = atoms.settingsValueAtom(environment);
      const unmount = registry.mount(settingsAtom);
      try {
        // oxlint-disable-next-line effecttsgo/global-date -- polled from the switch's promises, outside an Effect runtime.
        const deadline = Date.now() + (atoms.settingsWaitMs ?? SETTINGS_WAIT_MS);
        // oxlint-disable-next-line effecttsgo/global-date -- as above.
        while (registry.get(settingsAtom) === null && Date.now() < deadline) {
          // oxlint-disable-next-line effecttsgo/global-timers -- as above.
          await new Promise((resolve) => setTimeout(resolve, SETTINGS_POLL_MS));
        }
        if (registry.get(settingsAtom)?.fwaiGatewayEnabled === true) return true;
        if (atoms.hasGatewayQuota !== undefined && !(await atoms.hasGatewayQuota())) return false;
        // The same steps as each app's Route through fwai Gateway switch.
        const { userCode } = await run(atoms.gatewayConnect, {
          environmentId: environment,
          input: {},
        });
        await atoms.approveDeviceCode(userCode);
        await run(atoms.updateSettings, {
          environmentId: environment,
          input: { patch: { fwaiGatewayEnabled: true } },
        });
        return true;
      } finally {
        unmount();
      }
    },
    remove: async (environmentId) => {
      await run(atoms.remove, id(environmentId));
    },
  };
}
