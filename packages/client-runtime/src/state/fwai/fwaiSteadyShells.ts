// oxlint-disable effecttsgo/global-timers -- The syncing delay runs in web and native clients, outside an Effect runtime.
import type { EnvironmentId, OrchestrationV2ShellSnapshot, ServerConfig } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";

import {
  AVAILABLE_CONNECTION_STATE,
  type SupervisorConnectionState,
} from "../../connection/model.ts";
import { type EnvironmentCatalogState, enabledEnvironmentIds } from "../connections.ts";
import type { EnvironmentShellState } from "../shell.ts";
import { SYNCING_SHOW_DELAY_MS, type SteadyShellInput } from "../steadyShells.ts";

/**
 * fwai's list rows: each environment's rows show as soon as they are complete, without
 * waiting for other environments. Rows still wait while a replay is incomplete, and while the
 * user drags or scrolls the list, so it does not reorder under the finger.
 */
export type FwaiSteadyShellInput = Omit<SteadyShellInput, "retryAt">;

export interface FwaiSteadyShellSignals {
  /** Changes each time the app comes back from the background. */
  readonly foreground: number;
  /** Changes each time the user asks for the latest rows. */
  readonly requests: number;
  /** A list shows the rows. While none does, nothing holds them. */
  readonly onScreen: boolean;
  /** The user drags or scrolls a list. */
  readonly interacting: boolean;
}

interface FwaiSteadyShell {
  readonly shown: OrchestrationV2ShellSnapshot | null;
  readonly shownSequence: number | null;
  readonly shownGeneration: number;
  /** The input's generation at the last step, shown or not. */
  readonly generation: number;
  /** A server snapshot came while the connection synchronizes, so the rows are complete. */
  readonly caughtUp: boolean;
  /**
   * Read live when the app came back, and has not answered the supervisor's probe since: a
   * socket that died in the background reads live until it is replaced.
   */
  readonly unconfirmed: boolean;
  /** The `rowActions` count when the environment was last live. */
  readonly rowActions: number;
  readonly confirmedResumes: number;
}

export interface FwaiSteadyShellsState {
  readonly shells: ReadonlyMap<EnvironmentId, FwaiSteadyShell>;
  readonly foreground: number;
  readonly requests: number;
}

export const EMPTY_FWAI_STEADY_SHELLS_STATE: FwaiSteadyShellsState = {
  shells: new Map(),
  foreground: 0,
  requests: 0,
};

const DEFAULT_SIGNALS: FwaiSteadyShellSignals = {
  foreground: 0,
  requests: 0,
  onScreen: true,
  interacting: false,
};

const NO_ENVIRONMENTS: ReadonlySet<EnvironmentId> = new Set();

function sameShell(a: FwaiSteadyShell, b: FwaiSteadyShell): boolean {
  return (
    a.shown === b.shown &&
    a.shownSequence === b.shownSequence &&
    a.shownGeneration === b.shownGeneration &&
    a.generation === b.generation &&
    a.caughtUp === b.caughtUp &&
    a.unconfirmed === b.unconfirmed &&
    a.rowActions === b.rowActions &&
    a.confirmedResumes === b.confirmedResumes
  );
}

/**
 * Which snapshot of each environment a list shows. Rows show once their environment is live or
 * a server snapshot came; a replay before that waits, and so do server changes while the user
 * scrolls. Local changes, the user's own row actions and requests show at once.
 */
export function stepFwaiSteadyShells(
  previous: FwaiSteadyShellsState,
  inputs: ReadonlyArray<FwaiSteadyShellInput>,
  signals: FwaiSteadyShellSignals = DEFAULT_SIGNALS,
): FwaiSteadyShellsState {
  const resumed = signals.foreground !== previous.foreground;
  const requested = signals.requests !== previous.requests;
  const holdForUser = signals.interacting && signals.onScreen && !requested;
  const shells = new Map<EnvironmentId, FwaiSteadyShell>();

  for (const input of inputs) {
    const current = previous.shells.get(input.environmentId);
    const live = input.status === "live";
    let next: FwaiSteadyShell;
    if (current === undefined) {
      next = {
        shown: input.snapshot,
        shownSequence: input.serverSequence,
        shownGeneration: input.generation,
        generation: input.generation,
        caughtUp: false,
        unconfirmed: false,
        rowActions: input.rowActions,
        confirmedResumes: input.confirmedResumes,
      };
    } else {
      // Only the probe's answer confirms a socket; a replacement's shell synchronizes.
      const unconfirmed =
        live &&
        input.confirmedResumes === current.confirmedResumes &&
        (resumed ? input.active : current.unconfirmed);
      const caughtUp =
        input.status === "synchronizing" &&
        (current.caughtUp || input.generation > current.generation);
      const complete = input.status !== "synchronizing" || caughtUp;
      // Without new server data the change is local (cached links, rows loaded on demand), and
      // an environment that shows nothing (its cache is not read yet) has nothing to hold back.
      const local =
        current.shown === null ||
        (input.serverSequence === current.shownSequence &&
          input.generation === current.shownGeneration);
      // After the user moves or removes a row, the environment's rows follow the live data
      // until it is live, so the change shows even during a replay.
      const userActed = input.rowActions !== current.rowActions;
      const state = {
        generation: input.generation,
        caughtUp,
        unconfirmed,
        rowActions: live ? input.rowActions : current.rowActions,
        confirmedResumes: input.confirmedResumes,
      };
      next =
        local || userActed || (complete && !holdForUser)
          ? {
              ...state,
              shown: input.snapshot,
              shownSequence: input.serverSequence,
              shownGeneration: input.generation,
            }
          : { ...current, ...state };
    }
    shells.set(
      input.environmentId,
      current !== undefined && sameShell(current, next) ? current : next,
    );
  }

  const unchanged =
    signals.foreground === previous.foreground &&
    signals.requests === previous.requests &&
    shells.size === previous.shells.size &&
    [...shells].every(([environmentId, shell]) => previous.shells.get(environmentId) === shell);
  return unchanged
    ? previous
    : { shells, foreground: signals.foreground, requests: signals.requests };
}

/** The user drags or scrolls a thread list. Clients that track it set it. */
export const fwaiListInteractingAtom = Atom.make(false).pipe(
  Atom.keepAlive,
  Atom.withLabel("fwai-list-interacting"),
);

/**
 * The connection is checking in: connected, or on its first attempt since it last worked, which
 * includes replacing a socket that missed its probe. Later retries are not, so a machine that is
 * down shows only the reconnect and error statuses in the header.
 */
function checkingIn(connection: SupervisorConnectionState): boolean {
  return (
    connection.phase === "connected" ||
    (connection.phase === "connecting" &&
      connection.attempt <= 1 &&
      connection.lastFailure?.reason !== "approval-pending")
  );
}

/**
 * The connection is checking in or retrying, so rows it has not refreshed can be out of date.
 * Offline, blocked and approval-pending hosts keep their own statuses.
 */
function refreshing(connection: SupervisorConnectionState): boolean {
  return (
    connection.phase === "connected" ||
    ((connection.phase === "connecting" || connection.phase === "backoff") &&
      connection.lastFailure?.reason !== "approval-pending")
  );
}

/** The connection can bring fresh rows soon. `alwaysOn` false: only a connected socket counts. */
function activeConnection(connection: SupervisorConnectionState, alwaysOn: boolean): boolean {
  if (connection === AVAILABLE_CONNECTION_STATE) return alwaysOn;
  if (connection.lastFailure?.reason === "approval-pending") return false;
  return connection.phase === "connected" || (connection.phase === "connecting" && alwaysOn);
}

/** `previous` while it has the same members as `ids`, so views do not redraw. */
function keepSameIds(
  previous: ReadonlySet<EnvironmentId> | null,
  ids: ReadonlySet<EnvironmentId>,
): ReadonlySet<EnvironmentId> {
  return previous !== null && previous.size === ids.size && [...ids].every((id) => previous.has(id))
    ? previous
    : ids;
}

/**
 * Snapshots for lists that arrange threads across environments; see `stepFwaiSteadyShells`.
 * Same inputs and atoms as upstream's `createSteadyShellAtoms`, which `state/shell` replaces
 * with this. Point reads (a thread's own shell, route checks) keep the live snapshot.
 */
export function createFwaiSteadyShellAtoms<E>(input: {
  readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  readonly snapshotAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<OrchestrationV2ShellSnapshot | null>;
  readonly shellStateAtom: (environmentId: EnvironmentId) => Atom.Atom<EnvironmentShellState>;
  readonly rowActionsAtom: (environmentId: EnvironmentId) => Atom.Atom<number>;
  readonly connectionStateAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<SupervisorConnectionState, E>>;
  readonly serverConfigValueAtom: (environmentId: EnvironmentId) => Atom.Atom<ServerConfig | null>;
  /** Counts returns of the app from the background. Without it, there are none. */
  readonly foregroundAtom?: Atom.Atom<number>;
  /** Whether a list shows the rows. Without it, one always does. */
  readonly onScreenAtom?: Atom.Atom<boolean>;
  /** Whether the user drags or scrolls a list. Defaults to `fwaiListInteractingAtom`. */
  readonly interactingAtom?: Atom.Atom<boolean>;
}) {
  const interactingAtom = input.interactingAtom ?? fwaiListInteractingAtom;
  const alwaysOnAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => get(input.serverConfigValueAtom(environmentId))?.environment.alwaysOn),
  );
  const connectionAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) =>
      AsyncResult.getOrElse(
        get(input.connectionStateAtom(environmentId)),
        () => AVAILABLE_CONNECTION_STATE,
      ),
    ),
  );
  const latestRequestsAtom = Atom.make(0).pipe(
    Atom.keepAlive,
    Atom.withLabel("steady-shells-latest-requests"),
  );
  // Outlives the atom's rebuilds, and its unmount while no list is on screen.
  let state = EMPTY_FWAI_STEADY_SHELLS_STATE;
  const stateAtom = Atom.make((get) => {
    const inputs: Array<FwaiSteadyShellInput> = [];
    for (const environmentId of enabledEnvironmentIds(get(input.catalogValueAtom))) {
      const snapshot = get(input.snapshotAtom(environmentId));
      const shell = get(input.shellStateAtom(environmentId));
      const connection = get(connectionAtom(environmentId));
      inputs.push({
        environmentId,
        snapshot,
        serverSequence: snapshot?.snapshotSequence ?? null,
        status: shell.status,
        generation: shell.generation,
        active: activeConnection(connection, get(alwaysOnAtom(environmentId)) !== false),
        rowActions: get(input.rowActionsAtom(environmentId)),
        confirmedResumes: connection.confirmedResumes ?? 0,
      });
    }
    state = stepFwaiSteadyShells(state, inputs, {
      foreground: input.foregroundAtom === undefined ? 0 : get(input.foregroundAtom),
      requests: get(latestRequestsAtom),
      onScreen: input.onScreenAtom === undefined ? true : get(input.onScreenAtom),
      interacting: get(interactingAtom),
    });
    return state;
  }).pipe(Atom.withLabel("steady-shells"));

  const snapshotAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make(
      (get): OrchestrationV2ShellSnapshot | null =>
        get(stateAtom).shells.get(environmentId)?.shown ?? null,
    ).pipe(Atom.withLabel(`steady-shell-snapshot:${environmentId}`)),
  );

  // Reads the live snapshots too, so it is current when a handler reads it once.
  const holdingEnvironmentIdsAtom = Atom.make((get): ReadonlySet<EnvironmentId> => {
    const { shells } = get(stateAtom);
    const ids = new Set<EnvironmentId>();
    for (const environmentId of enabledEnvironmentIds(get(input.catalogValueAtom))) {
      if (shells.get(environmentId)?.shown !== get(input.snapshotAtom(environmentId))) {
        ids.add(environmentId);
      }
    }
    return keepSameIds(Option.getOrNull(get.self<ReadonlySet<EnvironmentId>>()), ids);
  }).pipe(Atom.withLabel("steady-shells-holding-environments"));
  const holdingAtom = Atom.make((get) => get(holdingEnvironmentIdsAtom).size > 0).pipe(
    Atom.withLabel("steady-shells-holding"),
  );
  const checkingInAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => checkingIn(get(connectionAtom(environmentId)))),
  );

  /**
   * Whether the environment shows rows that this connection has not refreshed yet. Rows held
   * while the user scrolls are current, so they do not count.
   */
  const staleRows = (get: Atom.AtomContext, environmentId: EnvironmentId): boolean => {
    const shell = get(stateAtom).shells.get(environmentId);
    if (shell === undefined || shell.shown === null) return false;
    const { status, error } = get(input.shellStateAtom(environmentId));
    // `cached` without an error: the rows came from the device cache or a dropped socket, and
    // this connection has not synchronized them yet, as on a cold start or a missed probe.
    return (
      (status === "cached" && Option.isNone(error)) ||
      shell.unconfirmed ||
      (status === "synchronizing" && !shell.caughtUp)
    );
  };

  /**
   * The enabled environments `matches` picks, each once it has matched for
   * `SYNCING_SHOW_DELAY_MS`, so a quick resume shows nothing.
   */
  const delayedEnvironmentIdsAtom = (
    label: string,
    matches: (get: Atom.AtomContext, environmentId: EnvironmentId) => boolean,
  ) => {
    // Kept outside the atom, like `state`: when each environment's current run of matches began.
    const since = new Map<EnvironmentId, number>();
    return Atom.make((get): ReadonlySet<EnvironmentId> => {
      // oxlint-disable-next-line effecttsgo/global-date -- The show delay is wall-clock time.
      const at = Date.now();
      const matched = new Set<EnvironmentId>();
      const ids = new Set<EnvironmentId>();
      let wakeAt = Infinity;
      for (const environmentId of enabledEnvironmentIds(get(input.catalogValueAtom))) {
        if (!matches(get, environmentId)) continue;
        matched.add(environmentId);
        const start = since.get(environmentId) ?? at;
        since.set(environmentId, start);
        const showAt = start + SYNCING_SHOW_DELAY_MS;
        if (at >= showAt) ids.add(environmentId);
        else wakeAt = Math.min(wakeAt, showAt);
      }
      for (const environmentId of since.keys()) {
        if (!matched.has(environmentId)) since.delete(environmentId);
      }
      if (wakeAt !== Infinity) {
        const timer = setTimeout(() => get.refreshSelf(), wakeAt - at);
        get.addFinalizer(() => clearTimeout(timer));
      }
      if (ids.size === 0) return NO_ENVIRONMENTS;
      return keepSameIds(Option.getOrNull(get.self<ReadonlySet<EnvironmentId>>()), ids);
    }).pipe(Atom.withLabel(label));
  };

  const staleRowEnvironmentIdsAtom = delayedEnvironmentIdsAtom(
    "steady-shells-stale-row-environments",
    (get, environmentId) =>
      refreshing(get(connectionAtom(environmentId))) && staleRows(get, environmentId),
  );
  const syncingEnvironmentIdsAtom = delayedEnvironmentIdsAtom(
    "steady-shells-syncing-environments",
    (get, environmentId) => get(checkingInAtom(environmentId)) && staleRows(get, environmentId),
  );

  const unconfirmedAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make(
      (get) =>
        get(stateAtom).shells.get(environmentId)?.unconfirmed === true &&
        get(checkingInAtom(environmentId)),
    ).pipe(Atom.withLabel(`steady-shells-unconfirmed:${environmentId}`)),
  );

  return {
    /** The snapshot a thread list shows for an environment. */
    snapshotAtom,
    /** True while a list shows rows older than the server data the client holds. */
    holdingAtom,
    /** The environments whose list rows are older than the server data the client holds. */
    holdingEnvironmentIdsAtom,
    /** Add one to show every environment's latest rows now, for an action that plans from them. */
    latestRequestsAtom,
    /**
     * Environments whose listed rows may be out of date while the host checks in or retries. A
     * shell error, offline, blocked or approval-pending host ends it. Empty until that lasts
     * `SYNCING_SHOW_DELAY_MS`, so a quick resume shows nothing. Rows read this.
     */
    staleRowEnvironmentIdsAtom,
    /**
     * The same, limited to hosts that are checking in rather than retrying, so a host that stays
     * down falls back to the reconnect statuses. The header reads this.
     */
    syncingEnvironmentIdsAtom,
    /**
     * The environment's socket read live when the app came back and has not answered since, so
     * a thread it shows can be out of date even though its state reads live.
     */
    unconfirmedAtom,
  };
}
