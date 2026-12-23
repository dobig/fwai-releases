import { describe, expect, it } from "vite-plus/test";

import type { FwaiCloudEnvironmentStatus } from "@t3tools/contracts";

import {
  createFwaiCloudEnvironmentController,
  FWAI_CLOUD_ENVIRONMENT_INITIAL_STATE,
  type FwaiCloudEnvironmentController,
  type FwaiCloudEnvironmentViewState,
} from "./fwaiCloudEnvironment.ts";
import {
  refreshFwaiCloudEnvironmentOnReturn,
  refreshFwaiCloudEnvironmentWhenIdle,
  runFwaiCloudEnvironmentClientAction,
} from "./fwaiCloudEnvironmentAction.ts";

/** A controller whose switch walks through `phases` as it is flipped. */
const fakeController = (
  initial: Partial<FwaiCloudEnvironmentViewState>,
  phases: ReadonlyArray<FwaiCloudEnvironmentViewState["phase"]>,
) => {
  let state: FwaiCloudEnvironmentViewState = {
    ...FWAI_CLOUD_ENVIRONMENT_INITIAL_STATE,
    ...initial,
  };
  const listeners = new Set<() => void>();
  const calls: Array<string> = [];
  const set = (patch: Partial<FwaiCloudEnvironmentViewState>) => {
    state = { ...state, ...patch };
    for (const listener of listeners) listener();
  };
  const walk = async (desired: boolean) => {
    for (const phase of phases) {
      await Promise.resolve();
      set({ phase, desired });
    }
  };
  const controller: FwaiCloudEnvironmentController = {
    getState: () => state,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    refresh: async () => {
      calls.push("refresh");
    },
    setEnabled: async (enabled) => {
      calls.push(enabled ? "on" : "off");
      await walk(enabled);
    },
    retry: async () => {
      calls.push("retry");
      await walk(true);
    },
    reset: () => undefined,
  };
  return { controller, calls };
};

describe("runFwaiCloudEnvironmentClientAction", () => {
  it("flips the client's own switch and answers once it settles", async () => {
    const { controller, calls } = fakeController({ phase: "off" }, ["initializing", "connected"]);
    const outcome = await runFwaiCloudEnvironmentClientAction(controller, "turn_on");
    expect(calls).toEqual(["on"]);
    expect(outcome).toMatchObject({
      type: "ok",
      result: {
        action: "cloud_environment",
        settled: true,
        state: { phase: "connected", desired: true },
      },
    });
  });

  it("answers after its wait with settled false while the switch goes on", async () => {
    const { controller } = fakeController({ phase: "off" }, ["initializing"]);
    const outcome = await runFwaiCloudEnvironmentClientAction(controller, "turn_on", { waitMs: 5 });
    expect(outcome).toMatchObject({
      type: "ok",
      result: { settled: false, state: { phase: "initializing" } },
    });
  });

  it("refuses without an account or an entitlement", async () => {
    expect(await runFwaiCloudEnvironmentClientAction(null, "turn_off")).toMatchObject({
      type: "error",
    });
    const { controller, calls } = fakeController({ phase: "off", entitled: false }, []);
    const outcome = await runFwaiCloudEnvironmentClientAction(controller, "turn_on");
    expect(outcome).toMatchObject({
      type: "error",
      message: expect.stringContaining("not enabled"),
    });
    // The grant is read again first; it may have been granted since.
    expect(calls).toEqual(["refresh"]);
  });

  it("reads status again as Settings does, and leaves a start under way alone", async () => {
    const idle = fakeController({ phase: "connected", desired: true }, []);
    expect(await runFwaiCloudEnvironmentClientAction(idle.controller, "status")).toMatchObject({
      type: "ok",
      result: { action: "cloud_environment", settled: true, state: { phase: "connected" } },
    });
    expect(idle.calls).toEqual(["refresh"]);

    const busy = fakeController({ phase: "initializing", desired: true }, []);
    expect(await runFwaiCloudEnvironmentClientAction(busy.controller, "status")).toMatchObject({
      type: "ok",
      result: { settled: false, state: { phase: "initializing" } },
    });
    expect(busy.calls).toEqual([]);
    expect(await runFwaiCloudEnvironmentClientAction(null, "status")).toMatchObject({
      type: "error",
    });
  });
});

describe("reading the state before a retry", () => {
  it("answers unsettled when the read follows a start under way past the wait", async () => {
    const { controller, calls } = fakeController({}, []);
    let listener = () => undefined as void;
    let phase: FwaiCloudEnvironmentViewState["phase"] = "unknown";
    const following: FwaiCloudEnvironmentController = {
      ...controller,
      getState: () => ({ ...controller.getState(), phase }),
      subscribe: (next) => {
        listener = next;
        return () => undefined;
      },
      refresh: () => {
        calls.push("refresh");
        phase = "initializing";
        listener();
        return new Promise<void>(() => undefined);
      },
    };
    const outcome = await runFwaiCloudEnvironmentClientAction(following, "retry", { waitMs: 0 });
    expect(calls).toEqual(["refresh"]);
    expect(outcome).toMatchObject({
      type: "ok",
      result: { settled: false, state: { phase: "initializing" } },
    });
  });
});

describe("refreshing the switch's state", () => {
  it("reads again only when nothing is under way, and on return only once read before", () => {
    const busy = fakeController({ phase: "initializing" }, []);
    refreshFwaiCloudEnvironmentWhenIdle(busy.controller);
    expect(busy.calls).toEqual([]);
    const unread = fakeController({ phase: "unknown" }, []);
    refreshFwaiCloudEnvironmentOnReturn(unread.controller);
    expect(unread.calls).toEqual([]);
    refreshFwaiCloudEnvironmentWhenIdle(unread.controller);
    expect(unread.calls).toEqual(["refresh"]);
    const read = fakeController({ phase: "connected" }, []);
    refreshFwaiCloudEnvironmentOnReturn(read.controller);
    expect(read.calls).toEqual(["refresh"]);
  });
});

const ENV = "env-cloud-1";

/** The real switch over a control plane in memory; `hold` keeps a read or start waiting. */
function realSwitch(
  initial: FwaiCloudEnvironmentStatus,
  options: {
    readonly entitled?: boolean;
    readonly hold?: { readonly status?: Promise<void>; readonly start?: Promise<void> };
  } = {},
) {
  const calls: Array<string> = [];
  let reads = 0;
  let stopped!: () => void;
  const stopCalled = new Promise<void>((resolve) => {
    stopped = resolve;
  });
  let status = initial;
  const saved = new Set<string>([ENV]);
  const controller = createFwaiCloudEnvironmentController({
    api: {
      entitled: async () => options.entitled ?? true,
      status: async () => {
        reads += 1;
        await options.hold?.status;
        return status;
      },
      start: async () => {
        calls.push("start");
        await options.hold?.start;
        status = { state: "running", environmentId: ENV, displayName: "cloud", bound: true };
        return status;
      },
      stop: async () => {
        calls.push("stop");
        stopped();
        status = { state: "stopped", environmentId: ENV, bound: true };
        return status;
      },
    },
    getAccessToken: async () => "token",
    approveDeviceCode: async () => undefined,
    client: {
      isSaved: (id) => saved.has(id),
      discover: async () => true,
      register: async (id) => void saved.add(id),
      isConnected: (id) => saved.has(id),
      enableGatewayRouting: async () => undefined,
      remove: async (id) => void saved.delete(id),
    },
    sleep: async () => undefined,
  });
  return { controller, calls, stopCalled, reads: () => reads };
}

const held = () => {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
};

describe("runFwaiCloudEnvironmentClientAction with the real switch", () => {
  it("turns it on from a client that never opened Settings without reading first", async () => {
    const { controller, calls } = realSwitch({ state: "none", bound: false });
    const outcome = await runFwaiCloudEnvironmentClientAction(controller, "turn_on");
    expect(calls).toEqual(["start"]);
    expect(outcome).toMatchObject({
      type: "ok",
      result: { settled: true, state: { phase: "connected", desired: true } },
    });
    // The grant is known, so Settings' switch is not left disabled.
    expect(controller.getState().entitled).toBe(true);
  });

  it("retries a start that failed elsewhere, read from the control plane", async () => {
    const { controller, calls } = realSwitch({ state: "error", detail: "node full" });
    const outcome = await runFwaiCloudEnvironmentClientAction(controller, "retry");
    expect(calls).toEqual(["start"]);
    expect(outcome).toMatchObject({ type: "ok", result: { state: { phase: "connected" } } });
  });

  it("answers before stopping the cloud environment the agent runs in", async () => {
    const { controller, calls, stopCalled } = realSwitch({
      state: "running",
      environmentId: ENV,
      displayName: "cloud",
      bound: true,
    });
    const answer = await runFwaiCloudEnvironmentClientAction(controller, "turn_off", {
      stopsThisEnvironment: true,
    });
    expect(calls).toEqual([]);
    if (!("afterAnswer" in answer)) throw new Error("expected an answer sent before the stop");
    expect(answer.outcome).toMatchObject({
      type: "ok",
      result: { settled: false, state: { phase: "stopping", desired: false } },
    });
    answer.afterAnswer();
    await stopCalled;
    expect(calls).toEqual(["stop"]);
  });

  it("reads status as Settings does: off, or on and connected", async () => {
    const off = realSwitch({ state: "stopped", environmentId: ENV, bound: true });
    expect(await runFwaiCloudEnvironmentClientAction(off.controller, "status")).toMatchObject({
      type: "ok",
      result: { settled: true, state: { phase: "off", desired: false, entitled: true } },
    });
    expect(off.reads()).toBe(1);
    const on = realSwitch({
      state: "running",
      environmentId: ENV,
      displayName: "cloud",
      bound: true,
    });
    expect(await runFwaiCloudEnvironmentClientAction(on.controller, "status")).toMatchObject({
      type: "ok",
      result: {
        settled: true,
        state: { phase: "connected", desired: true, environmentId: ENV, displayName: "cloud" },
      },
    });
    expect(on.calls).toEqual([]);
  });

  it("says an account without the grant is not enabled rather than plain off", async () => {
    const { controller, reads } = realSwitch({ state: "none", bound: false }, { entitled: false });
    expect(await runFwaiCloudEnvironmentClientAction(controller, "status")).toMatchObject({
      type: "ok",
      result: { settled: true, state: { phase: "off", entitled: false } },
    });
    expect(reads()).toBe(0);
  });

  it("leaves a start under way alone instead of reading over it", async () => {
    const start = held();
    const { controller, calls, reads } = realSwitch(
      { state: "none", bound: false },
      { hold: { start: start.promise } },
    );
    const turningOn = controller.setEnabled(true);
    expect(controller.getState().phase).toBe("initializing");
    expect(await runFwaiCloudEnvironmentClientAction(controller, "status")).toMatchObject({
      type: "ok",
      result: { settled: false, state: { phase: "initializing", desired: true } },
    });
    expect(reads()).toBe(0);
    start.release();
    await turningOn;
    expect(calls).toEqual(["start"]);
    expect(controller.getState().phase).toBe("connected");
  });

  it("waits for a read under way and answers with what it read", async () => {
    const read = held();
    const { controller, reads } = realSwitch(
      { state: "stopped", environmentId: ENV, bound: true },
      { hold: { status: read.promise } },
    );
    const reading = controller.refresh();
    expect(controller.getState().phase).toBe("loading");
    const answer = runFwaiCloudEnvironmentClientAction(controller, "status");
    read.release();
    expect(await answer).toMatchObject({
      type: "ok",
      result: { settled: true, state: { phase: "off", entitled: true } },
    });
    await reading;
    expect(reads()).toBe(1);
  });

  it("waits for a read under way to reach a running environment's connection", async () => {
    const read = held();
    const { controller, reads } = realSwitch(
      { state: "running", environmentId: ENV, displayName: "cloud", bound: true },
      { hold: { status: read.promise } },
    );
    const reading = controller.refresh();
    const answer = runFwaiCloudEnvironmentClientAction(controller, "status");
    read.release();
    expect(await answer).toMatchObject({
      type: "ok",
      result: {
        settled: true,
        state: { phase: "connected", environmentId: ENV, displayName: "cloud" },
      },
    });
    await reading;
    expect(reads()).toBe(1);
  });
});
