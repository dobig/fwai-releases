import {
  type FwaiCloudEnvironmentErrorCode,
  type FwaiCloudEnvironmentStage,
  type FwaiCloudEnvironmentStatus,
  fwaiCloudEnvironmentStage,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import {
  type FwaiCloudEnvironmentApi,
  FwaiCloudEnvironmentRequestError,
  isFwaiCloudEnvironmentRequestError,
  isRetryableFwaiCloudEnvironmentError,
} from "./fwaiCloudEnvironmentApi.ts";

export {
  type FwaiCloudEnvironmentApi,
  type FwaiCloudEnvironmentApiOptions,
  FwaiCloudEnvironmentRequestError,
  isFwaiCloudEnvironmentRequestError,
  makeFwaiCloudEnvironmentApi,
} from "./fwaiCloudEnvironmentApi.ts";
export {
  createFwaiCloudEnvironmentClientHooks,
  type FwaiCloudEnvironmentClientAtoms,
} from "./fwaiCloudEnvironmentClient.ts";

/**
 * The "Connect to cloud environment" switch for web, desktop and mobile. The control plane owns
 * the state; each client reads it on load. Off removes the environment from this client, so it
 * stays hidden until it runs again.
 */
export type FwaiCloudEnvironmentPhase =
  /** Nothing read yet (or no account). */
  | "unknown"
  | "loading"
  /** Off: no container, or a stopped one. */
  | "off"
  | "initializing"
  | "connecting"
  | "connected"
  | "stopping"
  | "error";

export interface FwaiCloudEnvironmentViewState {
  readonly phase: FwaiCloudEnvironmentPhase;
  /** The gateway's grant; null until read. */
  readonly entitled: boolean | null;
  /** What the switch shows: the state the user asked for, or the server's when idle. */
  readonly desired: boolean;
  readonly environmentId: string | null;
  readonly displayName: string | null;
  /** Whether the connected environment routes Claude and Codex through fwai Gateway. */
  readonly routed: boolean;
  /** What the control plane is doing while `initializing` or `stopping`; null when it does not say. */
  readonly stage: FwaiCloudEnvironmentStage | null;
  readonly error: {
    readonly code: FwaiCloudEnvironmentErrorCode;
    readonly detail: string | null;
    /** What retrying does. */
    readonly retry: "load" | "on" | "off";
  } | null;
}

export const FWAI_CLOUD_ENVIRONMENT_INITIAL_STATE: FwaiCloudEnvironmentViewState = {
  phase: "unknown",
  entitled: null,
  desired: false,
  environmentId: null,
  displayName: null,
  routed: false,
  stage: null,
  error: null,
};

/** What a client does with its own environments; each app wires its atoms in. */
export interface FwaiCloudEnvironmentClientHooks {
  readonly isSaved: (environmentId: string) => boolean;
  /** Refreshes the account's Connect list; true once it lists the environment. */
  readonly discover: (environmentId: string) => Promise<boolean>;
  readonly register: (environmentId: string, label: string) => Promise<void>;
  readonly isConnected: (environmentId: string) => boolean;
  /**
   * Turns Route through fwai Gateway on for the environment unless it already is, or returns
   * `false` when the account has no gateway allowance to route through.
   */
  readonly enableGatewayRouting: (environmentId: string) => Promise<boolean | void>;
  readonly remove: (environmentId: string) => Promise<void>;
}

export interface FwaiCloudEnvironmentControllerOptions {
  readonly api: FwaiCloudEnvironmentApi;
  readonly getAccessToken: () => Promise<string | null>;
  readonly approveDeviceCode: (userCode: string) => Promise<void>;
  readonly client: FwaiCloudEnvironmentClientHooks;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
  /** Poll spacing and limits; tests shorten them. */
  readonly timing?: Partial<FwaiCloudEnvironmentTiming>;
}

export interface FwaiCloudEnvironmentTiming {
  /** Spacing of status reads for the first `fastPollWindowMs` of a wait, and of local checks. */
  readonly pollMs: number;
  readonly fastPollWindowMs: number;
  /** Spacing of status reads after that. */
  readonly slowPollMs: number;
  /**
   * How long a start or stop is followed, network errors included, before the switch shows a
   * timeout with Retry. A first start pulls the image and waits for the Connect sign-in.
   */
  readonly bindTimeoutMs: number;
  readonly discoverTimeoutMs: number;
  readonly connectTimeoutMs: number;
}

const DEFAULT_TIMING: FwaiCloudEnvironmentTiming = {
  pollMs: 2_000,
  fastPollWindowMs: 30_000,
  slowPollMs: 5_000,
  bindTimeoutMs: 10 * 60_000,
  discoverTimeoutMs: 2 * 60_000,
  connectTimeoutMs: 2 * 60_000,
};

export interface FwaiCloudEnvironmentController {
  readonly getState: () => FwaiCloudEnvironmentViewState;
  readonly subscribe: (listener: () => void) => () => void;
  /**
   * Reads the grant and the server's state, and picks up where the server is: follows a start or
   * stop under way (started here before the app went away, or on another device), connects a
   * running one, hides a stopped one.
   */
  readonly refresh: () => Promise<void>;
  readonly setEnabled: (enabled: boolean) => Promise<void>;
  readonly retry: () => Promise<void>;
  /** Forget everything, e.g. on sign-out. */
  readonly reset: () => void;
}

/** The environment a stopped cloud environment had; clients hide it from their Connect lists. */
export function hiddenFwaiCloudEnvironmentId(state: FwaiCloudEnvironmentViewState): string | null {
  return state.phase === "off" || state.phase === "stopping" ? state.environmentId : null;
}

/**
 * The switch shows for a signed-in account in a build with a control plane. A client with its own
 * environment (desktop, a locally served web app) also needs Route through fwai Gateway on there;
 * one without (mobile, hosted web) does not, since the cloud environment routes by itself. Once
 * on, it stays so it can always be turned off.
 */
export function fwaiCloudEnvironmentSwitchVisible(input: {
  readonly configured: boolean;
  readonly signedIn: boolean;
  /** Route through fwai Gateway on this client's own environment; null when it has none. */
  readonly ownEnvironmentRouting: boolean | null;
  readonly state: FwaiCloudEnvironmentViewState;
}): boolean {
  return (
    input.configured &&
    input.signedIn &&
    (input.ownEnvironmentRouting !== false || input.state.desired)
  );
}

/** A newer run (the user flipped the switch again) ended this one. */
class Superseded extends Schema.TaggedError<Superseded>()("Superseded", {}) {}
const isSuperseded = Schema.is(Superseded);

export function createFwaiCloudEnvironmentController(
  options: FwaiCloudEnvironmentControllerOptions,
): FwaiCloudEnvironmentController {
  const timing = { ...DEFAULT_TIMING, ...options.timing };
  const sleep =
    options.sleep ??
    ((ms: number) =>
      // oxlint-disable-next-line effecttsgo/global-timers -- the switch runs as promises from React handlers, outside an Effect runtime.
      new Promise<void>((resolve) => setTimeout(resolve, ms)));
  // oxlint-disable-next-line effecttsgo/global-date -- deadlines for the same promise-based polls.
  const now = options.now ?? (() => Date.now());
  const listeners = new Set<() => void>();
  let state = FWAI_CLOUD_ENVIRONMENT_INITIAL_STATE;
  // Each run owns a generation; a newer one ends it.
  let generation = 0;

  const set = (patch: Partial<FwaiCloudEnvironmentViewState>) => {
    state = { ...state, ...patch };
    for (const listener of listeners) listener();
  };

  const begin = () => ++generation;
  const check = (run: number) => {
    if (run !== generation) throw new Superseded();
  };

  const token = async (): Promise<string> => {
    const accessToken = await options.getAccessToken();
    if (accessToken === null) {
      throw new FwaiCloudEnvironmentRequestError({ code: "unauthorized" });
    }
    return accessToken;
  };

  const fromStatus = (status: FwaiCloudEnvironmentStatus) => ({
    environmentId: status.environmentId ?? state.environmentId,
    displayName: status.displayName ?? state.displayName,
  });

  const fail = (run: number, cause: unknown, retry: "load" | "on" | "off") => {
    if (isSuperseded(cause) || run !== generation) return;
    const error = isFwaiCloudEnvironmentRequestError(cause)
      ? { code: cause.code, detail: cause.detail ?? null, retry }
      : {
          code: "unknown" as const,
          detail: cause instanceof Error ? cause.message : null,
          retry,
        };
    set({
      phase: "error",
      stage: null,
      error,
      ...(error.code === "not_entitled" ? { entitled: false, desired: false } : {}),
    });
  };

  /** Connect sign-in codes this client approved; a code shows until the server sees it used. */
  const approved = new Set<string>();

  const failedStatus = (status: FwaiCloudEnvironmentStatus) => {
    const detail = status.detail || status.message;
    return new FwaiCloudEnvironmentRequestError({
      code: "provision_failed",
      ...(detail ? { detail } : {}),
    });
  };

  /**
   * Whether the status is where `goal` wants it; throws when it cannot get there. Approves the
   * environment's Connect sign-in on the way.
   */
  const reached = async (
    run: number,
    status: FwaiCloudEnvironmentStatus,
    goal: "on" | "off",
  ): Promise<boolean> => {
    const stage = fwaiCloudEnvironmentStage(status);
    set({ ...fromStatus(status), stage });
    if (status.state === "error") throw failedStatus(status);
    if (goal === "off") {
      return (status.state === "none" || status.state === "stopped") && stage !== "stopping";
    }
    const code = status.pendingDeviceCode?.userCode;
    if (code && !approved.has(code)) {
      await options.approveDeviceCode(code);
      check(run);
      approved.add(code);
    }
    if (status.state === "running" && status.bound === true && status.environmentId) return true;
    if (status.state === "none" || status.state === "stopped") {
      throw new FwaiCloudEnvironmentRequestError({
        code: "provision_failed",
        detail: "The cloud environment stopped while it was starting.",
      });
    }
    // Running, nothing under way, and the last sign-in did not link: waiting changes nothing.
    if (status.state === "running" && status.bound !== true && stage === null && status.detail) {
      throw failedStatus(status);
    }
    return false;
  };

  /**
   * Sends `first` (start, stop, or a status already read), then reads the status every
   * `pollMs`, after `fastPollWindowMs` every `slowPollMs`, until `goal` is reached. Network
   * failures are retried until `bindTimeoutMs`; every request is idempotent.
   */
  const follow = async (
    run: number,
    accessToken: string,
    goal: "on" | "off",
    first: () => Promise<FwaiCloudEnvironmentStatus>,
  ): Promise<FwaiCloudEnvironmentStatus> => {
    const began = now();
    const deadline = began + timing.bindTimeoutMs;
    let request = first;
    for (;;) {
      let status: FwaiCloudEnvironmentStatus | null = null;
      try {
        status = await request();
      } catch (cause) {
        if (!isRetryableFwaiCloudEnvironmentError(cause)) throw cause;
      }
      check(run);
      if (status !== null) {
        request = () => options.api.status(accessToken);
        if (await reached(run, status, goal)) return status;
      }
      if (now() >= deadline) throw new FwaiCloudEnvironmentRequestError({ code: "timeout" });
      await sleep(now() - began < timing.fastPollWindowMs ? timing.pollMs : timing.slowPollMs);
      check(run);
    }
  };

  /** Follows the environment until it runs and is bound, then connects this client to it. */
  const followOn = async (
    run: number,
    accessToken: string,
    first: () => Promise<FwaiCloudEnvironmentStatus>,
  ) => {
    const status = await follow(run, accessToken, "on", first);
    await connect(run, status.environmentId!, status.displayName ?? null);
  };

  /** Saves the environment here if needed, waits for its connection, then routes it. */
  const connect = async (run: number, environmentId: string, displayName: string | null) => {
    set({ phase: "connecting", environmentId, displayName });
    const { client } = options;
    if (!client.isSaved(environmentId)) {
      const deadline = now() + timing.discoverTimeoutMs;
      while (!(await client.discover(environmentId))) {
        check(run);
        if (now() >= deadline) throw new FwaiCloudEnvironmentRequestError({ code: "timeout" });
        await sleep(timing.pollMs);
        check(run);
      }
      check(run);
      await client.register(environmentId, displayName ?? environmentId);
      check(run);
    }
    const deadline = now() + timing.connectTimeoutMs;
    while (!client.isConnected(environmentId)) {
      if (now() >= deadline) throw new FwaiCloudEnvironmentRequestError({ code: "timeout" });
      await sleep(timing.pollMs);
      check(run);
    }
    const routed = (await client.enableGatewayRouting(environmentId)) !== false;
    check(run);
    set({ phase: "connected", routed, stage: null, error: null });
  };

  const turnOn = async () => {
    const run = begin();
    set({ phase: "initializing", desired: true, stage: null, error: null });
    try {
      const accessToken = await token();
      check(run);
      // Only an entitled account starts one: a start from outside Settings leaves the grant known.
      await followOn(run, accessToken, () =>
        options.api.start(accessToken).then((status) => {
          check(run);
          set({ entitled: true });
          return status;
        }),
      );
    } catch (cause) {
      fail(run, cause, "on");
    }
  };

  const hideStopped = async (environmentId: string | null) => {
    if (environmentId !== null && options.client.isSaved(environmentId)) {
      await options.client.remove(environmentId);
    }
  };

  const followOff = async (
    run: number,
    accessToken: string,
    first: () => Promise<FwaiCloudEnvironmentStatus>,
  ) => {
    await follow(run, accessToken, "off", first);
    await hideStopped(state.environmentId);
    check(run);
    set({ phase: "off", routed: false, stage: null });
  };

  const turnOff = async () => {
    const run = begin();
    set({ phase: "stopping", desired: false, stage: null, error: null });
    try {
      const accessToken = await token();
      check(run);
      await followOff(run, accessToken, () => options.api.stop(accessToken));
    } catch (cause) {
      fail(run, cause, "off");
    }
  };

  const refresh = async () => {
    const run = begin();
    set({ phase: "loading", error: null });
    try {
      const accessToken = await token();
      check(run);
      const entitled = await options.api.entitled(accessToken);
      check(run);
      if (!entitled) {
        set({ phase: "off", entitled: false, desired: false, routed: false, stage: null });
        return;
      }
      set({ entitled: true });
      const status = await options.api.status(accessToken);
      check(run);
      const read = () => Promise.resolve(status);
      switch (status.state) {
        case "none":
        case "stopped":
          if (fwaiCloudEnvironmentStage(status) === "stopping") {
            set({ phase: "stopping", desired: false });
            await followOff(run, accessToken, read);
            return;
          }
          set({ ...fromStatus(status), phase: "off", desired: false, routed: false, stage: null });
          await hideStopped(status.environmentId ?? null);
          return;
        case "error":
          set({ ...fromStatus(status), desired: true, stage: null });
          throw failedStatus(status);
        case "starting":
        case "running":
          // Turned on here before the app went away, or on another device: finish here.
          set({ phase: "initializing", desired: true });
          await followOn(run, accessToken, read);
          return;
      }
    } catch (cause) {
      fail(run, cause, state.desired ? "on" : "load");
    }
  };

  return {
    getState: () => state,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    refresh,
    setEnabled: (enabled) => {
      if (enabled && state.entitled === false) return Promise.resolve();
      return enabled ? turnOn() : turnOff();
    },
    retry: () => {
      const retry = state.error?.retry ?? "load";
      return retry === "on" ? turnOn() : retry === "off" ? turnOff() : refresh();
    },
    reset: () => {
      begin();
      state = FWAI_CLOUD_ENVIRONMENT_INITIAL_STATE;
      for (const listener of listeners) listener();
    },
  };
}

export * from "./fwaiCloudEnvironmentAction.ts";
