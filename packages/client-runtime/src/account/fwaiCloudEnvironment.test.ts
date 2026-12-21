import { EnvironmentId, type FwaiCloudEnvironmentStatus } from "@t3tools/contracts";
import * as Layer from "effect/Layer";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { FetchHttpClient } from "effect/http";
import { describe, expect, it } from "vite-plus/test";

import {
  createFwaiCloudEnvironmentClientHooks,
  createFwaiCloudEnvironmentController,
  type FwaiCloudEnvironmentApi,
  type FwaiCloudEnvironmentClientHooks,
  FwaiCloudEnvironmentRequestError,
  type FwaiCloudEnvironmentTiming,
  fwaiCloudEnvironmentSwitchVisible,
  hiddenFwaiCloudEnvironmentId,
  isFwaiCloudEnvironmentRequestError,
  makeFwaiCloudEnvironmentApi,
} from "./fwaiCloudEnvironment.ts";

const ENV = "env-cloud-1";

/** A control plane and a client whose environments live in memory. */
function harness(input: {
  readonly entitled?: boolean;
  readonly initial?: FwaiCloudEnvironmentStatus;
  /** Status answers after start, in order; the last repeats. */
  readonly afterStart?: ReadonlyArray<FwaiCloudEnvironmentStatus>;
  readonly start?: FwaiCloudEnvironmentStatus | FwaiCloudEnvironmentRequestError;
  /** Polls before the Connect list shows the environment. */
  readonly discoverAfter?: number;
  readonly saved?: boolean;
  readonly routingFails?: boolean;
  /** Status reads that fail as if the network dropped them, before answers come through. */
  readonly statusFailures?: number;
  readonly timing?: Partial<FwaiCloudEnvironmentTiming>;
}) {
  const calls: string[] = [];
  let status: FwaiCloudEnvironmentStatus = input.initial ?? { state: "none", bound: false };
  let afterStart: ReadonlyArray<FwaiCloudEnvironmentStatus> = [];
  const saved = new Set<string>(input.saved ? [ENV] : []);
  const routed = new Set<string>();
  let discoverCalls = 0;
  let routingFails = input.routingFails ?? false;
  let statusFailures = input.statusFailures ?? 0;
  let clock = 0;
  const sleeps: number[] = [];

  const api: FwaiCloudEnvironmentApi = {
    entitled: async () => {
      calls.push("entitled");
      return input.entitled ?? true;
    },
    status: async () => {
      calls.push("status");
      if (statusFailures > 0) {
        statusFailures -= 1;
        throw new FwaiCloudEnvironmentRequestError({ code: "unreachable" });
      }
      if (afterStart.length > 0) {
        status = afterStart[0]!;
        if (afterStart.length > 1) afterStart = afterStart.slice(1);
      }
      return status;
    },
    start: async () => {
      calls.push("start");
      if (isFwaiCloudEnvironmentRequestError(input.start)) throw input.start;
      afterStart = input.afterStart ?? [
        { state: "running", environmentId: ENV, displayName: "dobig 的云端环境", bound: true },
      ];
      return input.start ?? { state: "starting", pendingDeviceCode: { userCode: "ABCD-EFGH" } };
    },
    stop: async () => {
      calls.push("stop");
      status = { ...status, state: "stopped" };
      afterStart = [];
      return status;
    },
  };

  const controller = createFwaiCloudEnvironmentController({
    api,
    getAccessToken: async () => "token",
    approveDeviceCode: async (userCode) => {
      calls.push(`approve:${userCode}`);
    },
    client: {
      isSaved: (id) => saved.has(id),
      discover: async (id) => {
        calls.push(`discover:${id}`);
        discoverCalls += 1;
        return discoverCalls > (input.discoverAfter ?? 0);
      },
      register: async (id, label) => {
        calls.push(`register:${id}:${label}`);
        saved.add(id);
      },
      isConnected: (id) => saved.has(id),
      enableGatewayRouting: async (id) => {
        calls.push(`route:${id}`);
        if (routingFails) throw new Error("routing failed");
        routed.add(id);
      },
      remove: async (id) => {
        calls.push(`remove:${id}`);
        saved.delete(id);
      },
    },
    sleep: async (ms) => {
      sleeps.push(ms);
      clock += ms;
    },
    now: () => clock,
    timing: {
      pollMs: 1_000,
      bindTimeoutMs: 10_000,
      discoverTimeoutMs: 10_000,
      ...input.timing,
    },
  });

  return {
    controller,
    calls,
    sleeps,
    saved,
    routed,
    fixRouting: () => {
      routingFails = false;
    },
  };
}

describe("fwai cloud environment switch", () => {
  it("turns on: starts, approves the Connect code, waits for the binding, connects and routes", async () => {
    const h = harness({
      discoverAfter: 1,
      afterStart: [
        { state: "starting", bound: false },
        { state: "running", environmentId: ENV, displayName: "dobig 的云端环境", bound: false },
        { state: "running", environmentId: ENV, displayName: "dobig 的云端环境", bound: true },
      ],
    });
    await h.controller.refresh();
    expect(h.controller.getState()).toMatchObject({ phase: "off", entitled: true });

    await h.controller.setEnabled(true);

    expect(h.controller.getState()).toMatchObject({
      phase: "connected",
      desired: true,
      environmentId: ENV,
      displayName: "dobig 的云端环境",
      error: null,
    });
    expect(h.calls).toEqual([
      "entitled",
      "status",
      "start",
      "approve:ABCD-EFGH",
      "status",
      "status",
      "status",
      `discover:${ENV}`,
      `discover:${ENV}`,
      `register:${ENV}:dobig 的云端环境`,
      `route:${ENV}`,
    ]);
    expect(h.routed.has(ENV)).toBe(true);
  });

  it("turns off: stops the container and hides the environment here", async () => {
    const h = harness({});
    await h.controller.setEnabled(true);
    expect(h.saved.has(ENV)).toBe(true);

    await h.controller.setEnabled(false);

    expect(h.calls.slice(-2)).toEqual(["stop", `remove:${ENV}`]);
    expect(h.saved.has(ENV)).toBe(false);
    const state = h.controller.getState();
    expect(state).toMatchObject({ phase: "off", desired: false });
    expect(hiddenFwaiCloudEnvironmentId(state)).toBe(ENV);
  });

  it("turns on again: reuses the same environment, with no code to approve", async () => {
    const h = harness({
      initial: { state: "stopped", environmentId: ENV, displayName: "cloud", bound: true },
      start: { state: "starting" },
    });
    await h.controller.refresh();
    expect(h.controller.getState().phase).toBe("off");

    await h.controller.setEnabled(true);

    expect(h.calls.filter((call) => call.startsWith("approve"))).toEqual([]);
    expect(h.calls).toContain(`register:${ENV}:dobig 的云端环境`);
    expect(h.controller.getState()).toMatchObject({ phase: "connected", environmentId: ENV });
  });

  it("follows the server: a container another device started connects here on load", async () => {
    const h = harness({
      initial: { state: "running", environmentId: ENV, displayName: "cloud", bound: true },
    });
    await h.controller.refresh();
    expect(h.calls).not.toContain("start");
    expect(h.calls).toContain(`register:${ENV}:cloud`);
    expect(h.controller.getState()).toMatchObject({ phase: "connected", desired: true });
  });

  it("hides an environment another device stopped", async () => {
    const h = harness({
      initial: { state: "stopped", environmentId: ENV, displayName: "cloud", bound: true },
      saved: true,
    });
    await h.controller.refresh();
    expect(h.calls).toContain(`remove:${ENV}`);
    expect(h.saved.has(ENV)).toBe(false);
  });

  it("reads an account without the grant as not entitled and never asks the control plane", async () => {
    const h = harness({ entitled: false });
    await h.controller.refresh();
    expect(h.controller.getState()).toMatchObject({ entitled: false, phase: "off" });
    expect(h.calls).toEqual(["entitled"]);
    await h.controller.setEnabled(true);
    expect(h.calls).toEqual(["entitled"]);
  });

  it("shows a refused start and retries it", async () => {
    const h = harness({
      start: new FwaiCloudEnvironmentRequestError({ code: "capacity_full", status: 503 }),
    });
    await h.controller.setEnabled(true);
    expect(h.controller.getState()).toMatchObject({
      phase: "error",
      desired: true,
      error: { code: "capacity_full", retry: "on" },
    });
  });

  it("retries the step that failed", async () => {
    const h = harness({ routingFails: true });
    await h.controller.setEnabled(true);
    expect(h.controller.getState()).toMatchObject({ phase: "error", error: { retry: "on" } });

    h.fixRouting();
    await h.controller.retry();
    expect(h.controller.getState()).toMatchObject({ phase: "connected", error: null });
  });

  it("connects without gateway routing when the account has no gateway quota", async () => {
    const h = harness({});
    const registry = AtomRegistry.make();
    const envId = EnvironmentId.make(ENV);
    const settingsAtom = Atom.make({ fwaiGatewayEnabled: false });
    const actions: string[] = [];
    const client = createFwaiCloudEnvironmentClientHooks({
      registry,
      catalogValueAtom: Atom.make({ entries: new Map([[envId, {} as never]]) }) as never,
      register: (() => Atom.make(AsyncResult.initial())) as never,
      remove: (() => Atom.make(AsyncResult.initial())) as never,
      discoveryStateAtom: Atom.make({ environments: new Map() }) as never,
      refreshDiscovery: (() => Atom.make(AsyncResult.initial())) as never,
      connectedEnvironmentIdsAtom: Atom.make([envId]),
      settingsValueAtom: () => settingsAtom,
      gatewayConnect: (() => {
        actions.push("gatewayConnect");
        return Atom.make(AsyncResult.success({ userCode: "DEV-1" }));
      }) as never,
      updateSettings: (() => {
        actions.push("updateSettings");
        return Atom.make(AsyncResult.success({}));
      }) as never,
      approveDeviceCode: async (code) => {
        actions.push(`approve:${code}`);
      },
      hasGatewayQuota: async () => false,
    });
    const controller = createFwaiCloudEnvironmentController({
      api: {
        entitled: async () => true,
        status: async () => ({
          state: "running",
          environmentId: ENV,
          displayName: "BYOM cloud",
          bound: true,
        }),
        start: async () => ({
          state: "running",
          environmentId: ENV,
          displayName: "BYOM cloud",
          bound: true,
        }),
        stop: async () => ({ state: "stopped" }),
      },
      getAccessToken: async () => "token",
      approveDeviceCode: async () => undefined,
      client,
      sleep: async () => undefined,
    });

    await controller.setEnabled(true);

    expect(h.calls).toEqual([]);
    expect(actions).toEqual([]);
    expect(controller.getState()).toMatchObject({
      phase: "connected",
      environmentId: ENV,
      routed: false,
      error: null,
    });
  });

  it("gives up waiting for a binding that never comes", async () => {
    const h = harness({
      afterStart: [{ state: "running", environmentId: ENV, bound: false }],
    });
    await h.controller.setEnabled(true);
    expect(h.controller.getState()).toMatchObject({ phase: "error", error: { code: "timeout" } });
  });

  it("reports a container that failed to provision", async () => {
    const h = harness({
      afterStart: [{ state: "error", message: "image pull failed" }],
    });
    await h.controller.setEnabled(true);
    expect(h.controller.getState().error).toMatchObject({
      code: "provision_failed",
      detail: "image pull failed",
    });
  });

  it("lets a later switch end an earlier run", async () => {
    const h = harness({
      afterStart: [{ state: "starting", bound: false }],
    });
    const on = h.controller.setEnabled(true);
    const off = h.controller.setEnabled(false);
    await Promise.all([on, off]);
    expect(h.controller.getState()).toMatchObject({ phase: "off", desired: false, error: null });
  });
});

describe("fwai cloud environment switch: short polls", () => {
  const starting = (stage: string, extra: Partial<FwaiCloudEnvironmentStatus> = {}) =>
    ({ state: "starting", bound: false, stage, ...extra }) as FwaiCloudEnvironmentStatus;
  const ready: FwaiCloudEnvironmentStatus = {
    state: "running",
    environmentId: ENV,
    displayName: "cloud",
    bound: true,
    stage: "ready",
  };

  it("shows each stage, and approves a code that only GET reports, once", async () => {
    const h = harness({
      start: starting("creating"),
      afterStart: [
        starting("starting-container"),
        starting("awaiting-sign-in", { pendingDeviceCode: { userCode: "CODE-1" } }),
        starting("awaiting-sign-in", { pendingDeviceCode: { userCode: "CODE-1" } }),
        starting("connecting-tunnel", { bound: true }),
        ready,
      ],
    });
    const stages: Array<string | null> = [];
    h.controller.subscribe(() => {
      const { phase, stage } = h.controller.getState();
      if (phase === "initializing" && stages.at(-1) !== stage) stages.push(stage);
    });
    await h.controller.setEnabled(true);
    expect(stages).toEqual([
      null,
      "creating",
      "starting-container",
      "awaiting-sign-in",
      "connecting-tunnel",
      "ready",
    ]);
    expect(h.calls.filter((call) => call.startsWith("approve"))).toEqual(["approve:CODE-1"]);
    expect(h.controller.getState()).toMatchObject({ phase: "connected", stage: null });
  });

  it("polls every 2 s for the first 30 s, then every 5 s", async () => {
    const h = harness({
      start: starting("creating"),
      afterStart: [...Array.from({ length: 20 }, () => starting("creating")), ready],
      timing: {
        pollMs: 2_000,
        fastPollWindowMs: 30_000,
        slowPollMs: 5_000,
        bindTimeoutMs: 10 * 60_000,
      },
    });
    await h.controller.setEnabled(true);
    const polls = h.sleeps.slice(0, 20);
    expect(polls.slice(0, 15)).toEqual(Array.from({ length: 15 }, () => 2_000));
    expect(polls.slice(15)).toEqual(Array.from({ length: 5 }, () => 5_000));
    expect(h.controller.getState().phase).toBe("connected");
  });

  it("retries status reads the network dropped", async () => {
    const h = harness({ start: starting("creating"), afterStart: [ready], statusFailures: 3 });
    await h.controller.setEnabled(true);
    expect(h.calls.filter((call) => call === "status")).toHaveLength(4);
    expect(h.controller.getState()).toMatchObject({ phase: "connected", error: null });
  });

  it("retries a start the network dropped", async () => {
    let attempts = 0;
    const h = harness({ afterStart: [ready] });
    const controller = createFwaiCloudEnvironmentController({
      api: {
        entitled: async () => true,
        status: async () => ready,
        start: async () => {
          attempts += 1;
          if (attempts < 3)
            throw new FwaiCloudEnvironmentRequestError({ code: "unknown", status: 524 });
          return starting("creating");
        },
        stop: async () => ({ state: "stopped" }),
      },
      getAccessToken: async () => "token",
      approveDeviceCode: async () => undefined,
      client: { ...noopClient, isSaved: () => true, isConnected: () => true },
      sleep: async () => undefined,
    });
    await controller.setEnabled(true);
    expect(attempts).toBe(3);
    expect(controller.getState().phase).toBe("connected");
    expect(h.calls).toEqual([]);
  });

  it("gives up after the deadline with a timeout the user can retry", async () => {
    const h = harness({
      start: starting("creating"),
      afterStart: [starting("creating")],
      statusFailures: 1_000,
      timing: { bindTimeoutMs: 60_000 },
    });
    await h.controller.setEnabled(true);
    expect(h.controller.getState()).toMatchObject({
      phase: "error",
      error: { code: "timeout", retry: "on" },
    });
  });

  it("resumes a start under way on load, by the same path, and finishes registering here", async () => {
    const h = harness({
      initial: starting("awaiting-sign-in", { pendingDeviceCode: { userCode: "CODE-2" } }),
    });
    await h.controller.refresh();
    // This control plane never gets further; the client approved its code and kept following.
    expect(h.calls).toContain("approve:CODE-2");
    expect(h.calls).not.toContain("start");
    expect(h.controller.getState()).toMatchObject({ phase: "error", error: { code: "timeout" } });

    const resumed = harness({
      initial: ready,
      saved: false,
    });
    await resumed.controller.refresh();
    expect(resumed.calls).toContain(`register:${ENV}:cloud`);
    expect(resumed.controller.getState()).toMatchObject({ phase: "connected", desired: true });
  });

  it("resumes a stop under way on load, then hides the environment", async () => {
    let reads = 0;
    const controller = createFwaiCloudEnvironmentController({
      api: {
        entitled: async () => true,
        status: async () => {
          reads += 1;
          return reads < 3
            ? { state: "stopped", environmentId: ENV, stage: "stopping" }
            : { state: "stopped", environmentId: ENV };
        },
        start: async () => ready,
        stop: async () => ({ state: "stopped" }),
      },
      getAccessToken: async () => "token",
      approveDeviceCode: async () => undefined,
      client: { ...noopClient, isSaved: () => true, remove: async (id) => void removed.push(id) },
      sleep: async () => undefined,
    });
    const removed: string[] = [];
    const phases: string[] = [];
    controller.subscribe(() => {
      const { phase } = controller.getState();
      if (phases.at(-1) !== phase) phases.push(phase);
    });
    await controller.refresh();
    expect(phases).toEqual(["loading", "stopping", "off"]);
    expect(removed).toEqual([ENV]);
    expect(reads).toBe(3);
  });

  it("turning off follows the stop until the container is down", async () => {
    let reads = 0;
    const controller = createFwaiCloudEnvironmentController({
      api: {
        entitled: async () => true,
        status: async () => {
          reads += 1;
          return reads < 2
            ? { state: "stopped", environmentId: ENV, stage: "stopping" }
            : { state: "stopped", environmentId: ENV };
        },
        start: async () => ready,
        stop: async () => ({ state: "stopped", environmentId: ENV, stage: "stopping" }),
      },
      getAccessToken: async () => "token",
      approveDeviceCode: async () => undefined,
      client: noopClient,
      sleep: async () => undefined,
    });
    await controller.setEnabled(false);
    expect(reads).toBe(2);
    expect(controller.getState()).toMatchObject({ phase: "off", stage: null });
  });

  it("reports a sign-in that did not link instead of waiting it out", async () => {
    const h = harness({
      start: starting("creating"),
      afterStart: [{ state: "running", environmentId: ENV, bound: false, detail: "tunnel limit" }],
    });
    await h.controller.setEnabled(true);
    expect(h.controller.getState().error).toMatchObject({
      code: "provision_failed",
      detail: "tunnel limit",
    });
  });
});

const noopClient: FwaiCloudEnvironmentClientHooks = {
  isSaved: () => false,
  discover: async () => true,
  register: async () => undefined,
  isConnected: () => true,
  enableGatewayRouting: async () => undefined,
  remove: async () => undefined,
};

describe("cloud environment HTTP client", () => {
  const respond = (handler: (request: Request) => Response) =>
    makeFwaiCloudEnvironmentApi({
      cloudUrl: "https://cloud.test",
      gateway: { gatewayUrl: "https://gateway.test", clientId: "fwai" },
      httpClient: FetchHttpClient.layer.pipe(
        Layer.provide(
          Layer.succeed(FetchHttpClient.Fetch, (async (
            input: RequestInfo | URL,
            init?: RequestInit,
          ) => handler(new Request(input, init))) as typeof fetch),
        ),
      ),
    });

  it("sends the account token and reads the status", async () => {
    const seen: string[] = [];
    const api = respond((request) => {
      seen.push(`${request.method} ${request.url} ${request.headers.get("authorization")}`);
      return Response.json({
        state: "running",
        environmentId: ENV,
        displayName: "cloud",
        bound: true,
        extra: 1,
      });
    });
    await expect(api.status("tok")).resolves.toMatchObject({ state: "running", bound: true });
    expect(seen).toEqual(["GET https://cloud.test/v1/cloud-environment Bearer tok"]);
  });

  it("asks start and stop to answer at once and reads the status they answer", async () => {
    const seen: string[] = [];
    const api = respond((request) => {
      seen.push(`${request.method} ${new URL(request.url).pathname}`);
      return Response.json({ state: "starting", stage: "creating", stageSince: "x" });
    });
    const bodies: string[] = [];
    const recording = respond((request) => {
      void request.text().then((body) => bodies.push(body));
      return Response.json({ state: "stopped", stage: "stopping" });
    });
    await expect(api.start("tok")).resolves.toMatchObject({ state: "starting", stage: "creating" });
    await expect(recording.stop("tok")).resolves.toMatchObject({ state: "stopped" });
    expect(seen).toEqual(["POST /v1/cloud-environment/start"]);
    await Promise.resolve();
    expect(bodies).toEqual(['{"wait":false}']);
  });

  it("maps error bodies to codes", async () => {
    const api = respond((request) =>
      request.url.endsWith("/start")
        ? Response.json({ error: "capacity_full", message: "Host is full" }, { status: 503 })
        : Response.json({}, { status: 403 }),
    );
    await expect(api.start("tok")).rejects.toMatchObject({
      code: "capacity_full",
      status: 503,
      detail: "Host is full",
    });
    await expect(api.stop("tok")).rejects.toMatchObject({ code: "not_entitled" });
  });

  it("reads the grant from the gateway's introspection", async () => {
    const seen: string[] = [];
    const introspection = (fields: Record<string, unknown>) =>
      respond((request) => {
        seen.push(new URL(request.url).pathname);
        return Response.json({
          active: true,
          sub: "u",
          fwai_access: { allowed: true },
          fwai_cloud_environment: true,
          ...fields,
        });
      });
    await expect(introspection({}).entitled("tok")).resolves.toBe(true);
    await expect(introspection({ fwai_cloud_environment: false }).entitled("tok")).resolves.toBe(
      false,
    );
    await expect(
      introspection({ fwai_cloud_environment: undefined }).entitled("tok"),
    ).resolves.toBe(false);
    await expect(introspection({ fwai_access: { allowed: false } }).entitled("tok")).resolves.toBe(
      false,
    );
    await expect(introspection({ active: false }).entitled("tok")).resolves.toBe(false);
    expect(new Set(seen)).toEqual(new Set(["/v1/auth/introspect"]));
  });
});

describe("fwaiCloudEnvironmentSwitchVisible", () => {
  const off = createFwaiCloudEnvironmentController({
    api: {} as FwaiCloudEnvironmentApi,
    getAccessToken: async () => null,
    approveDeviceCode: async () => undefined,
    client: {} as never,
  }).getState();
  const on = { ...off, desired: true };

  it("needs a control plane and an account", () => {
    const base = { configured: true, signedIn: true, ownEnvironmentRouting: true, state: off };
    expect(fwaiCloudEnvironmentSwitchVisible(base)).toBe(true);
    expect(fwaiCloudEnvironmentSwitchVisible({ ...base, configured: false })).toBe(false);
    expect(fwaiCloudEnvironmentSwitchVisible({ ...base, signedIn: false })).toBe(false);
  });

  it("needs gateway routing on a client with its own environment", () => {
    const desktop = { configured: true, signedIn: true, state: off };
    expect(fwaiCloudEnvironmentSwitchVisible({ ...desktop, ownEnvironmentRouting: true })).toBe(
      true,
    );
    expect(fwaiCloudEnvironmentSwitchVisible({ ...desktop, ownEnvironmentRouting: false })).toBe(
      false,
    );
  });

  it("shows off on a client without its own environment, with nothing connected", () => {
    const phone = { configured: true, signedIn: true, ownEnvironmentRouting: null, state: off };
    expect(fwaiCloudEnvironmentSwitchVisible(phone)).toBe(true);
    expect(fwaiCloudEnvironmentSwitchVisible({ ...phone, signedIn: false })).toBe(false);
  });

  it("stays while on, so it can be turned off", () => {
    expect(
      fwaiCloudEnvironmentSwitchVisible({
        configured: true,
        signedIn: true,
        ownEnvironmentRouting: false,
        state: on,
      }),
    ).toBe(true);
  });
});
