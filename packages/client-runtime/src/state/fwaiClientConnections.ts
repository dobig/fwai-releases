// fwai: the `client_connections` client action, shared by web, desktop and mobile: the environments
// this client keeps, changed through the same catalog and onboarding as its own Settings.
import {
  type DesktopDiscoveredSshHost,
  type DesktopSshEnvironmentTarget,
  type EnvironmentId,
  type FwaiClientConnection,
  type FwaiClientConnectionsAction,
  type FwaiClientConnectionsState,
  type ServerConfig,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { AsyncResult, type Atom, type AtomRegistry } from "effect/reactivity";

import { type ConnectionCatalogEntry, isSharedEnvironmentEntry } from "../connection/catalog.ts";
import { AVAILABLE_CONNECTION_STATE, type SupervisorConnectionState } from "../connection/model.ts";
import * as ConnectionOnboarding from "../connection/onboarding.ts";
import { presentConnectionState } from "../connection/presentation.ts";
import type * as EnvironmentRegistry from "../connection/registry.ts";
import { connectionRoutes } from "../connection/routes.ts";
import type { EnvironmentCatalogState } from "./connections.ts";
import type { FwaiClientActionAnswer, FwaiClientActionOutcome } from "./fwaiClientActions.ts";
import {
  type AtomCommand,
  createRuntimeCommand,
  runAtomCommand,
  squashAtomCommandFailure,
} from "./runtime.ts";

/** What SSH needs from the desktop app's main process; absent on the phone. */
export interface FwaiClientSshPorts {
  readonly hosts: () => Promise<ReadonlyArray<DesktopDiscoveredSshHost>>;
  readonly resolve: (alias: string) => Promise<DesktopSshEnvironmentTarget>;
  /** Answers the password prompt for `target` that `run` raises with `password`, while it runs. */
  readonly withPassword: <A>(
    target: DesktopSshEnvironmentTarget,
    password: string,
    run: () => Promise<A>,
  ) => Promise<A>;
}

export interface FwaiClientConnectionsPorts {
  readonly catalog: () => EnvironmentCatalogState;
  readonly pair: (input: ConnectionOnboarding.PairingConnectionInput) => Promise<EnvironmentId>;
  readonly connectSsh: (target: DesktopSshEnvironmentTarget) => Promise<EnvironmentId>;
  readonly remove: (environmentId: EnvironmentId) => Promise<void>;
  readonly setEnabled: (environmentId: EnvironmentId, enabled: boolean) => Promise<void>;
  /** As Settings' Rename: the name on the environment's own server. */
  readonly rename: (environmentId: EnvironmentId, name: string) => Promise<void>;
  /** The environment's server config while this client is connected to it, else null. */
  readonly serverConfig: (environmentId: EnvironmentId) => Pick<ServerConfig, "environment"> | null;
  readonly ssh?: FwaiClientSshPorts;
}

const kindOf = (entry: ConnectionCatalogEntry): FwaiClientConnection["kind"] => {
  switch (entry.target._tag) {
    case "PrimaryConnectionTarget":
      return "local";
    case "RelayConnectionTarget":
      return "relay";
    case "SshConnectionTarget":
      return "ssh";
    case "BearerConnectionTarget":
      return "address";
  }
};

const addressOf = (entry: ConnectionCatalogEntry): string | null => {
  if (entry.target._tag === "PrimaryConnectionTarget") return entry.target.httpBaseUrl;
  const profile = Option.getOrNull(entry.profile);
  if (profile === null) return null;
  if (profile._tag === "BearerConnectionProfile") return profile.httpBaseUrl;
  const { target } = profile;
  return `${target.username === null ? "" : `${target.username}@`}${target.hostname}${
    target.port === null ? "" : `:${target.port}`
  }`;
};

const fwaiClientConnectionsList = (
  catalog: EnvironmentCatalogState,
): ReadonlyArray<FwaiClientConnection> =>
  [...catalog.entries].map(([environmentId, entry]) => ({
    environmentId,
    label: entry.target.label,
    kind: kindOf(entry),
    address: addressOf(entry),
    enabled: entry.enabled,
    shared: isSharedEnvironmentEntry(entry),
  }));

const required = <A>(value: A | undefined, message: string): A => {
  if (value === undefined) throw new Error(message);
  return value;
};

const known = (ports: FwaiClientConnectionsPorts, environmentId: EnvironmentId | undefined) => {
  const id = required(environmentId, "Give `environmentId`.");
  const entry = ports.catalog().entries.get(id);
  if (entry === undefined) throw new Error(`This client has no saved environment ${id}.`);
  return { id, entry };
};

/** `host` with a pairing code, or a pairing URL alone, as the Add environment dialog takes them. */
const pairingInput = (
  request: FwaiClientConnectionsAction,
): ConnectionOnboarding.PairingConnectionInput => {
  const pairing = required(request.pairing, "`add` needs a pairing code or URL.");
  return request.host === undefined
    ? { pairingUrl: pairing }
    : { host: request.host, pairingCode: pairing };
};

type Answer = FwaiClientActionOutcome | FwaiClientActionAnswer;

const ok = (state: FwaiClientConnectionsState): FwaiClientActionOutcome => ({
  type: "ok",
  result: { action: "client_connections", ...state },
});

/**
 * Runs the action. Removing or switching off the environment that asked ends the session its
 * answer travels on, so that answer goes first and the change follows it.
 */
export async function runFwaiClientConnectionsAction(
  ports: FwaiClientConnectionsPorts,
  request: FwaiClientConnectionsAction,
  askingEnvironmentId: EnvironmentId,
): Promise<Answer> {
  const list = () => fwaiClientConnectionsList(ports.catalog());
  const afterAnswering = (
    id: EnvironmentId,
    connections: ReadonlyArray<FwaiClientConnection>,
    change: () => Promise<void>,
  ): Answer | undefined =>
    id === askingEnvironmentId
      ? { outcome: ok({ connections }), afterAnswer: () => void change().catch(() => undefined) }
      : undefined;
  switch (request.operation) {
    case "list":
      return ok({ connections: list() });
    case "add": {
      const environmentId = await ports.pair(pairingInput(request));
      return ok({ environmentId, connections: list() });
    }
    case "remove": {
      const { id, entry } = known(ports, request.environmentId);
      if (entry.target._tag === "PrimaryConnectionTarget") {
        throw new Error("This client's own local environment cannot be removed.");
      }
      const later = afterAnswering(
        id,
        list().filter((connection) => connection.environmentId !== id),
        () => ports.remove(id),
      );
      if (later !== undefined) return later;
      await ports.remove(id);
      return ok({ connections: list() });
    }
    case "rename": {
      const { id } = known(ports, request.environmentId);
      const name = required(request.name, "`rename` needs `name`.").trim();
      const config = ports.serverConfig(id);
      if (config === null) throw new Error("Connect to this environment to rename it.");
      if (config.environment.capabilities.environmentName !== true) {
        throw new Error("Update fwai on this environment to rename it.");
      }
      await ports.rename(id, name);
      // The catalog takes the name from the server's next config; the answer shows it now.
      return ok({
        connections: list().map((connection) =>
          connection.environmentId === id && name !== ""
            ? { ...connection, label: name }
            : connection,
        ),
      });
    }
    default:
      return sshAnswer(ports, request, afterAnswering);
  }
}

const hasSshRoute = (entry: ConnectionCatalogEntry) =>
  connectionRoutes(entry).some(
    (route) =>
      route.target._tag === "SshConnectionTarget" ||
      Option.getOrNull(route.profile)?._tag === "SshConnectionProfile",
  );

async function sshAnswer(
  ports: FwaiClientConnectionsPorts,
  request: FwaiClientConnectionsAction,
  afterAnswering: (
    id: EnvironmentId,
    connections: ReadonlyArray<FwaiClientConnection>,
    change: () => Promise<void>,
  ) => Answer | undefined,
): Promise<Answer> {
  const ssh = ports.ssh;
  if (ssh === undefined) throw new Error("SSH environments are only available in the desktop app.");
  switch (request.operation) {
    case "ssh_hosts":
      return ok({ hosts: await ssh.hosts() });
    case "ssh_resolve":
      return ok({ target: await ssh.resolve(required(request.alias, "Give `alias`.")) });
    case "ssh_connect": {
      const target =
        request.target ?? (await ssh.resolve(required(request.alias, "Give `alias` or `target`.")));
      const connect = () => ports.connectSsh(target);
      const environmentId = await (request.password === undefined
        ? connect()
        : ssh.withPassword(target, request.password, connect));
      return ok({ environmentId, target, connections: fwaiClientConnectionsList(ports.catalog()) });
    }
    case "ssh_disconnect": {
      const { id, entry } = known(ports, request.environmentId);
      if (!hasSshRoute(entry)) throw new Error(`${id} has no SSH route.`);
      // As Settings' switch: off closes the tunnel and stops the managed server; connect undoes it.
      const off = () => ports.setEnabled(id, false);
      const later = afterAnswering(
        id,
        fwaiClientConnectionsList(ports.catalog()).map((connection) =>
          connection.environmentId === id ? { ...connection, enabled: false } : connection,
        ),
        off,
      );
      if (later !== undefined) return later;
      await off();
      return ok({ connections: fwaiClientConnectionsList(ports.catalog()) });
    }
    default:
      throw new Error(`Unknown operation ${request.operation}.`);
  }
}

const settle = async <W, A, E>(
  registry: AtomRegistry.AtomRegistry,
  command: AtomCommand<W, A, E>,
  input: W,
): Promise<A> => {
  const result = await runAtomCommand(registry, command, input, {
    reportFailure: false,
    reportDefect: false,
  });
  if (result._tag === "Success") return result.value;
  throw squashAtomCommandFailure(result);
};

/**
 * The ports every client shares: its catalog, and pairing, SSH and removal through the same
 * onboarding and catalog commands its Settings runs.
 */
export function fwaiClientConnectionsPortsFor<R, E>(input: {
  readonly runtime: Atom.AtomRuntime<
    EnvironmentRegistry.EnvironmentRegistry | ConnectionOnboarding.ConnectionOnboarding | R,
    E
  >;
  readonly registry: AtomRegistry.AtomRegistry;
  readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  readonly catalog: {
    readonly remove: AtomCommand<EnvironmentId, void, unknown>;
    readonly setEnabled: AtomCommand<
      { readonly environmentId: EnvironmentId; readonly enabled: boolean },
      void,
      unknown
    >;
    readonly stateAtom: (
      environmentId: EnvironmentId,
    ) => Atom.Atom<AsyncResult.AsyncResult<SupervisorConnectionState, unknown>>;
  };
  readonly rename: (environmentId: EnvironmentId, name: string) => Promise<void>;
  /** The last config the server sent; kept after a disconnect, so it is read only while connected. */
  readonly serverConfigAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<Pick<ServerConfig, "environment"> | null>;
  readonly ssh?: FwaiClientSshPorts;
}): FwaiClientConnectionsPorts {
  const pair = createRuntimeCommand(input.runtime, {
    label: "fwai:client-connections:pair",
    execute: (pairing: ConnectionOnboarding.PairingConnectionInput) =>
      Effect.flatMap(ConnectionOnboarding.ConnectionOnboarding, (onboarding) =>
        onboarding.registerPairing(pairing),
      ),
  });
  const connectSsh = createRuntimeCommand(input.runtime, {
    label: "fwai:client-connections:connect-ssh",
    execute: (target: DesktopSshEnvironmentTarget) =>
      Effect.flatMap(ConnectionOnboarding.ConnectionOnboarding, (onboarding) =>
        onboarding.registerSsh({ target, label: "" }),
      ),
  });
  return {
    catalog: () => input.registry.get(input.catalogValueAtom),
    pair: (pairing) => settle(input.registry, pair, pairing),
    connectSsh: (target) => settle(input.registry, connectSsh, target),
    remove: (environmentId) => settle(input.registry, input.catalog.remove, environmentId),
    setEnabled: (environmentId, enabled) =>
      settle(input.registry, input.catalog.setEnabled, { environmentId, enabled }),
    rename: input.rename,
    // As Settings' Rename: only an environment this client is connected to now.
    serverConfig: (environmentId) => {
      const state = AsyncResult.getOrElse(
        input.registry.get(input.catalog.stateAtom(environmentId)),
        () => AVAILABLE_CONNECTION_STATE,
      );
      return presentConnectionState(state).phase === "connected"
        ? input.registry.get(input.serverConfigAtom(environmentId))
        : null;
    },
    ...(input.ssh === undefined ? {} : { ssh: input.ssh }),
  };
}
