// fwai: a tool's request to read or flip the cloud environment switch, run in the client whose message
// started the run with that client's own controller, exactly as its Settings switch runs.
import type {
  FwaiClientCloudEnvironmentOperation,
  FwaiClientCloudEnvironmentState,
} from "@t3tools/contracts";

import type {
  FwaiCloudEnvironmentController,
  FwaiCloudEnvironmentViewState,
} from "./fwaiCloudEnvironment.ts";
import type {
  FwaiClientActionAnswer,
  FwaiClientActionOutcome,
} from "../state/fwaiClientActions.ts";

/**
 * How long the tool's answer waits for a read, then for the switch, to settle; the switch goes on
 * after. Both waits stay under the server's timeout for the answer.
 */
export const FWAI_CLOUD_ENVIRONMENT_ACTION_WAIT_MS = 20_000;

const BUSY: ReadonlySet<FwaiCloudEnvironmentViewState["phase"]> = new Set([
  "loading",
  "initializing",
  "connecting",
  "stopping",
]);

const isSettled = (state: FwaiCloudEnvironmentViewState) => !BUSY.has(state.phase);

const toolState = (state: FwaiCloudEnvironmentViewState): FwaiClientCloudEnvironmentState => ({
  phase: state.phase,
  desired: state.desired,
  entitled: state.entitled,
  environmentId: state.environmentId,
  displayName: state.displayName,
  stage: state.stage,
  error: state.error === null ? null : { code: state.error.code, detail: state.error.detail },
});

const answered = (state: FwaiCloudEnvironmentViewState): FwaiClientActionOutcome => ({
  type: "ok",
  result: { action: "cloud_environment", state: toolState(state), settled: isSettled(state) },
});

/** Reads the state again when nothing is under way, as on opening Settings or coming back. */
export function refreshFwaiCloudEnvironmentWhenIdle(
  controller: FwaiCloudEnvironmentController | null,
): void {
  if (controller !== null && isSettled(controller.getState())) void controller.refresh();
}

/** On coming back to the app: reads again a state read before, so another device's change shows. */
export function refreshFwaiCloudEnvironmentOnReturn(
  controller: FwaiCloudEnvironmentController | null,
): void {
  if (controller !== null && controller.getState().phase !== "unknown") {
    refreshFwaiCloudEnvironmentWhenIdle(controller);
  }
}

/** Runs `flip` and resolves once it or the state settles, or after `waitMs`. */
const flipAndWait = (
  controller: FwaiCloudEnvironmentController,
  flip: () => Promise<void>,
  waitMs: number,
) =>
  new Promise<FwaiCloudEnvironmentViewState>((resolve) => {
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      unsubscribe();
      resolve(controller.getState());
    };
    // oxlint-disable-next-line effecttsgo/global-timers -- the switch runs as promises, outside an Effect runtime.
    const timer = setTimeout(finish, waitMs);
    // Watching before flipping, so a switch that settles at once is not missed.
    const unsubscribe = controller.subscribe(() => {
      if (isSettled(controller.getState())) finish();
    });
    // The switch reports its own failures in its state; it never rejects.
    void flip()
      .catch(() => undefined)
      .finally(() => {
        if (isSettled(controller.getState())) finish();
      });
  });

export async function runFwaiCloudEnvironmentClientAction(
  controller: FwaiCloudEnvironmentController | null,
  operation: FwaiClientCloudEnvironmentOperation,
  options: { readonly waitMs?: number; readonly stopsThisEnvironment?: boolean } = {},
): Promise<FwaiClientActionOutcome | FwaiClientActionAnswer> {
  if (controller === null) {
    return {
      type: "error",
      message:
        // oxlint-disable-next-line t3code/no-untranslated-copy -- read by the agent, not shown to people
        "This client has no cloud environment switch: it is not signed in to fwai, or its build has no cloud environments.",
    };
  }
  const waitMs = options.waitMs ?? FWAI_CLOUD_ENVIRONMENT_ACTION_WAIT_MS;
  if (operation === "status") {
    // A read under way is awaited until it settles, not restarted.
    if (controller.getState().phase === "loading") {
      return answered(await flipAndWait(controller, () => Promise.resolve(), waitMs));
    }
    // As opening Settings: read again unless a start or stop is under way, whose state is live.
    if (!isSettled(controller.getState())) return answered(controller.getState());
    return answered(await flipAndWait(controller, () => controller.refresh(), waitMs));
  }
  // A grant read before, or an error from another device, may be stale: read it again first.
  // An unread state alone is no reason: the flip asks the control plane itself.
  const stale = controller.getState();
  if (
    isSettled(stale) &&
    ((operation === "turn_on" && stale.entitled === false) ||
      (operation === "retry" && (stale.phase === "unknown" || stale.error === null)))
  ) {
    // A read can follow a start or stop under way for minutes; the answer does not wait for it.
    const read = await flipAndWait(controller, () => controller.refresh(), waitMs);
    // Another device may have started it meanwhile: a fresh read of it on is the answer.
    if (!isSettled(read) || (operation === "turn_on" && read.phase === "connected")) {
      return answered(read);
    }
  }
  const state = controller.getState();
  if (operation !== "turn_off" && state.entitled === false) {
    return {
      type: "error",
      // oxlint-disable-next-line t3code/no-untranslated-copy -- read by the agent, not shown to people
      message: "This account is not enabled for a cloud environment.",
    };
  }
  // A retry with no failed start or stop to repeat has nothing to do.
  if (operation === "retry" && (state.error === null || state.error.retry === "load")) {
    return answered(state);
  }
  const flip =
    operation === "retry"
      ? () => controller.retry()
      : () => controller.setEnabled(operation === "turn_on");
  const stops = operation === "turn_off" || (operation === "retry" && state.error?.retry === "off");
  if (stops && options.stopsThisEnvironment === true) {
    // Stopping the environment that asked ends the call: answer first, then flip.
    return {
      outcome: answered({ ...state, phase: "stopping", desired: false }),
      afterAnswer: () => void flip().catch(() => undefined),
    };
  }
  return answered(await flipAndWait(controller, flip, waitMs));
}
