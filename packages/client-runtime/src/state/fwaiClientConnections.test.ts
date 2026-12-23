import { describe, expect, it } from "@effect/vitest";
import {
  type DesktopSshEnvironmentTarget,
  EnvironmentId,
  type FwaiClientConnectionsAction,
} from "@t3tools/contracts";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { BearerConnectionProfile, type ConnectionCatalogEntry } from "../connection/catalog.ts";
import {
  BearerConnectionTarget,
  PrimaryConnectionTarget,
  SshConnectionTarget,
} from "../connection/model.ts";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import { AVAILABLE_CONNECTION_STATE, type SupervisorConnectionPhase } from "../connection/model.ts";
import {
  type FwaiClientConnectionsPorts,
  fwaiClientConnectionsPortsFor,
  runFwaiClientConnectionsAction,
} from "./fwaiClientConnections.ts";

const local = EnvironmentId.make("env-local");
const office = EnvironmentId.make("env-office");
const devbox = EnvironmentId.make("env-devbox");

const devboxTarget: DesktopSshEnvironmentTarget = {
  alias: "devbox",
  hostname: "10.0.0.5",
  username: "me",
  port: 2222,
};

/** A client's catalog in memory, changed only through the ports the action uses. */
const makePorts = (withSsh: boolean) => {
  const entries = new Map<EnvironmentId, ConnectionCatalogEntry>([
    [
      local,
      {
        target: new PrimaryConnectionTarget({
          environmentId: local,
          label: "This Mac",
          httpBaseUrl: "http://127.0.0.1:3773",
          wsBaseUrl: "ws://127.0.0.1:3773",
        }),
        profile: Option.none(),
        enabled: true,
      },
    ],
  ]);
  const prompts: Array<string> = [];
  const renamed: Array<string> = [];
  /** Connected environments, and whether each can be renamed. */
  const configs = new Map<EnvironmentId, boolean>();
  const ports: FwaiClientConnectionsPorts = {
    catalog: () => ({ isReady: true, entries }),
    pair: async (input) => {
      const url = input.pairingUrl ?? `https://${input.host}`;
      entries.set(office, {
        target: new BearerConnectionTarget({
          environmentId: office,
          label: "Office",
          connectionId: "bearer:office",
        }),
        profile: Option.some(
          new BearerConnectionProfile({
            connectionId: "bearer:office",
            environmentId: office,
            label: "Office",
            httpBaseUrl: url,
            wsBaseUrl: url.replace("https", "wss"),
          }),
        ),
        enabled: true,
      });
      return office;
    },
    connectSsh: async () => {
      entries.set(devbox, {
        target: new SshConnectionTarget({
          environmentId: devbox,
          label: "devbox",
          connectionId: "ssh:devbox",
        }),
        profile: Option.none(),
        enabled: true,
      });
      return devbox;
    },
    remove: async (environmentId) => void entries.delete(environmentId),
    setEnabled: async (environmentId, enabled) => {
      const entry = entries.get(environmentId);
      if (entry !== undefined) entries.set(environmentId, { ...entry, enabled });
    },
    // The catalog takes a new name only from the server's next config, after the answer.
    rename: async (environmentId, name) => void renamed.push(`${environmentId}=${name}`),
    serverConfig: (environmentId) =>
      configs.has(environmentId)
        ? ({
            environment: { capabilities: { environmentName: configs.get(environmentId) } },
          } as never)
        : null,
    ...(withSsh
      ? {
          ssh: {
            hosts: async () => [{ ...devboxTarget, source: "ssh-config" as const }],
            resolve: async () => devboxTarget,
            withPassword: async (target, password, run) => {
              prompts.push(`${target.alias}:${password}`);
              return run();
            },
          },
        }
      : {}),
  };
  return { ports, entries, prompts, renamed, configs };
};

const elsewhere = EnvironmentId.make("env-asking");

const run = (
  ports: FwaiClientConnectionsPorts,
  request: Omit<FwaiClientConnectionsAction, "action">,
  asking: EnvironmentId = elsewhere,
) => runFwaiClientConnectionsAction(ports, { action: "client_connections", ...request }, asking);

const resultOf = async (promise: ReturnType<typeof run>) => {
  const answer = await promise;
  const outcome = "outcome" in answer ? answer.outcome : answer;
  if (outcome.type !== "ok" || outcome.result.action !== "client_connections") {
    throw new Error(JSON.stringify(outcome));
  }
  return outcome.result;
};

describe("client connections action", () => {
  it("adds by host and code, renames and removes, as the catalog shows them", async () => {
    const { ports, entries, renamed, configs } = makePorts(false);
    const listed = await resultOf(run(ports, { operation: "list" }));
    expect(listed.connections).toEqual([
      {
        environmentId: local,
        label: "This Mac",
        kind: "local",
        address: "http://127.0.0.1:3773",
        enabled: true,
        shared: false,
      },
    ]);
    const added = await resultOf(
      run(ports, { operation: "add", host: "office.example", pairing: "123456" }),
    );
    expect(added.environmentId).toBe(office);
    configs.set(office, true);
    expect(added.connections?.[1]).toMatchObject({
      kind: "address",
      address: "https://office.example",
    });
    const renamedNow = await resultOf(
      run(ports, { operation: "rename", environmentId: office, name: " Studio " }),
    );
    expect(renamed).toEqual([`${office}=Studio`]);
    expect(renamedNow.connections?.find((c) => c.environmentId === office)?.label).toBe("Studio");
    await resultOf(run(ports, { operation: "remove", environmentId: office }));
    expect([...entries.keys()]).toEqual([local]);
  });

  it("refuses to remove the local environment or an unknown one, and SSH on a phone", async () => {
    const { ports, entries } = makePorts(false);
    await expect(run(ports, { operation: "remove", environmentId: local })).rejects.toThrow(
      "cannot be removed",
    );
    await expect(run(ports, { operation: "remove", environmentId: devbox })).rejects.toThrow(
      "no saved environment",
    );
    await expect(run(ports, { operation: "ssh_hosts" })).rejects.toThrow("desktop app");
    expect(entries.size).toBe(1);
  });

  it("connects an SSH alias with its password, turns it off, and connects it again", async () => {
    const { ports, entries, prompts } = makePorts(true);
    const hosts = await resultOf(run(ports, { operation: "ssh_hosts" }));
    expect(hosts.hosts?.[0]?.alias).toBe("devbox");
    const connected = await resultOf(
      run(ports, { operation: "ssh_connect", alias: "devbox", password: "hunter2" }),
    );
    expect(connected).toMatchObject({ environmentId: devbox, target: devboxTarget });
    expect(prompts).toEqual(["devbox:hunter2"]);
    await resultOf(run(ports, { operation: "ssh_disconnect", environmentId: devbox }));
    expect(entries.get(devbox)?.enabled).toBe(false);
    await expect(run(ports, { operation: "ssh_disconnect", environmentId: local })).rejects.toThrow(
      "has no SSH route",
    );
    await resultOf(run(ports, { operation: "ssh_connect", target: devboxTarget }));
    expect(entries.get(devbox)?.enabled).toBe(true);
    expect(prompts).toEqual(["devbox:hunter2"]);
  });

  it("renames only a connected environment whose server can take the name", async () => {
    const { ports, renamed, configs } = makePorts(false);
    await ports.pair({ host: "office.example", pairingCode: "1" });
    await expect(
      run(ports, { operation: "rename", environmentId: office, name: "Studio" }),
    ).rejects.toThrow("Connect to this environment");
    configs.set(office, false);
    await expect(
      run(ports, { operation: "rename", environmentId: office, name: "Studio" }),
    ).rejects.toThrow("Update fwai");
    expect(renamed).toEqual([]);
  });

  it("removes or switches off the asking environment only after answering", async () => {
    const { ports, entries } = makePorts(true);
    await ports.pair({ host: "office.example", pairingCode: "1" });
    const answer = await run(ports, { operation: "remove", environmentId: office }, office);
    if (!("afterAnswer" in answer)) throw new Error("expected the answer first");
    expect(entries.has(office)).toBe(true);
    expect(answer.outcome).toMatchObject({ result: { connections: [{ environmentId: local }] } });
    answer.afterAnswer();
    await Promise.resolve();
    expect(entries.has(office)).toBe(false);

    await ports.connectSsh(devboxTarget);
    const off = await run(ports, { operation: "ssh_disconnect", environmentId: devbox }, devbox);
    if (!("afterAnswer" in off)) throw new Error("expected the answer first");
    expect(entries.get(devbox)?.enabled).toBe(true);
    off.afterAnswer();
    await Promise.resolve();
    expect(entries.get(devbox)?.enabled).toBe(false);
  });

  it("switches off an environment whose SSH route is an alternate one", async () => {
    const { ports, entries } = makePorts(true);
    await ports.pair({ host: "office.example", pairingCode: "1" });
    const entry = entries.get(office)!;
    entries.set(office, {
      ...entry,
      alternateRoutes: [
        {
          target: new SshConnectionTarget({
            environmentId: office,
            label: "office ssh",
            connectionId: "ssh:office",
          }),
          profile: Option.none(),
        },
      ],
    });
    await resultOf(run(ports, { operation: "ssh_disconnect", environmentId: office }));
    expect(entries.get(office)?.enabled).toBe(false);
  });

  it("takes a server's config only while connected, so a stale one never allows a rename", async () => {
    const { ports: base, renamed } = makePorts(false);
    await base.pair({ host: "office.example", pairingCode: "1" });
    const registry = AtomRegistry.make();
    const phase = Atom.make<SupervisorConnectionPhase>("backoff");
    // The last config the server sent stays cached after the connection drops.
    const cached = Atom.make({ environment: { capabilities: { environmentName: true } } });
    const ports = fwaiClientConnectionsPortsFor({
      runtime: Atom.runtime(Layer.empty) as never,
      registry,
      catalogValueAtom: Atom.make(() => base.catalog()),
      catalog: {
        remove: {} as never,
        setEnabled: {} as never,
        stateAtom: () =>
          Atom.make((get) =>
            AsyncResult.success({ ...AVAILABLE_CONNECTION_STATE, phase: get(phase) }),
          ),
      },
      rename: base.rename,
      serverConfigAtom: () => cached as never,
    });
    await expect(
      run(ports, { operation: "rename", environmentId: office, name: "Studio" }),
    ).rejects.toThrow("Connect to this environment to rename it.");
    expect(renamed).toEqual([]);
    registry.set(phase, "connected");
    await resultOf(run(ports, { operation: "rename", environmentId: office, name: "Studio" }));
    expect(renamed).toEqual([`${office}=Studio`]);
  });
});
