// fwai: this client's saved environments for the `client_connections` action: the browser's, or
// the desktop app's with SSH.
import {
  type FwaiClientConnectionsPorts,
  fwaiClientConnectionsPortsFor,
} from "@t3tools/client-runtime/state/fwai-client-connections";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";

import { environmentCatalog } from "../../connection/catalog";
import { connectionAtomRuntime } from "../../connection/runtime";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { serverEnvironment } from "../../state/server";
import { fwaiDesktopSshPorts } from "./desktopApp";

let ports: FwaiClientConnectionsPorts | undefined;

export function webClientConnectionsPorts(): FwaiClientConnectionsPorts {
  if (ports !== undefined) return ports;
  const bridge = typeof window === "undefined" ? undefined : window.desktopBridge;
  ports = fwaiClientConnectionsPortsFor({
    runtime: connectionAtomRuntime,
    registry: appAtomRegistry,
    catalogValueAtom: environmentCatalog.catalogValueAtom,
    catalog: environmentCatalog,
    rename: async (environmentId, name) => {
      const result = await runAtomCommand(
        appAtomRegistry,
        serverEnvironment.updateSettings,
        { environmentId, input: { patch: { environmentName: name } } },
        { reportFailure: false, reportDefect: false },
      );
      if (result._tag === "Failure") throw squashAtomCommandFailure(result);
    },
    serverConfigAtom: serverEnvironment.configValueAtom,
    ...(bridge === undefined ? {} : { ssh: fwaiDesktopSshPorts(bridge) }),
  });
  return ports;
}
