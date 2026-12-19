import {
  createFwaiSyncEnvironmentAtoms,
  mergeSyncEvents,
} from "@t3tools/client-runtime/state/fwai-sync-environment";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  FwaiLocalSyncCommand,
  FwaiLocalSyncCommandResult,
  FwaiSyncBindingView,
  FwaiSyncDesktopBridge,
  FwaiSyncEvent,
} from "@t3tools/contracts";
import { getMessages, msg } from "gt-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../../connection/runtime";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { localEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { fwaiCloudConfigured } from "../fwaiCloud";

export const fwaiSyncEnvironment = createFwaiSyncEnvironmentAtoms(connectionAtomRuntime);

/** The desktop's cloud sync, or null in a browser, on mobile, on desktop builds without it and in
 * stages without cloud environments. */
export function desktopSyncBridge(): FwaiSyncDesktopBridge | null {
  if (!fwaiCloudConfigured()) return null;
  return typeof window === "undefined" ? null : (window.desktopBridge?.fwaiSync ?? null);
}

/**
 * The desktop's local fwai server runs sync (`T3CODE_FWAI_SYNC_IN_SERVER`, decided by the main
 * process), so the UI talks to it over `fwai.localSync.*` instead of the bridge.
 */
function syncRunsInLocalServer(): boolean {
  const bridge = desktopSyncBridge();
  if (bridge === null) return false;
  // A synchronous IPC round trip; the answer holds for the app's lifetime.
  let answer = runsInServerByBridge.get(bridge);
  if (answer === undefined) {
    answer = bridge.runsInServer?.() === true;
    runsInServerByBridge.set(bridge, answer);
  }
  return answer;
}
const runsInServerByBridge = new WeakMap<FwaiSyncDesktopBridge, boolean>();

/** What the dialogs do to a binding, whichever side runs sync. */
export type FwaiSyncControl = Pick<
  FwaiSyncDesktopBridge,
  | "createBinding"
  | "pauseBinding"
  | "resumeBinding"
  | "removeBinding"
  | "setUploadLimit"
  | "confirmDeletions"
  | "discardDeletions"
  | "setDeletionGuard"
> & {
  /** Puts a settled conflict's kept copy back; only where the local server runs sync. */
  readonly restoreConflictCopy?: (bindingId: string, eventId: string) => Promise<void>;
};

export interface DesktopSyncState {
  /** This client holds the desktop bridge, so it can create and steer bindings. */
  readonly available: boolean;
  readonly loaded: boolean;
  readonly views: ReadonlyArray<FwaiSyncBindingView>;
  /** Recent safety events of every binding, newest last. */
  readonly events: ReadonlyArray<FwaiSyncEvent>;
  /** Why the local server does not sync (another platform, starting, failed); null when it does. */
  readonly unavailableReason: string | null;
}

const NO_BRIDGE: DesktopSyncState = {
  available: false,
  loaded: true,
  views: [],
  events: [],
  unavailableReason: null,
};

/** The main process runs sync and pushes it over the bridge (`T3CODE_FWAI_SYNC_IN_SERVER=0`). */
const bridgeSyncAtom = Atom.make((get): DesktopSyncState => {
  const sync = desktopSyncBridge();
  if (sync === null) return NO_BRIDGE;
  let state: DesktopSyncState = {
    available: true,
    loaded: false,
    views: [],
    events: [],
    unavailableReason: null,
  };
  let disposed = false;
  const set = (next: DesktopSyncState) => {
    if (disposed) return;
    state = next;
    get.setSelf(next);
  };
  get.addFinalizer(() => {
    disposed = true;
  });
  // Only the newest listing lands, so a slow answer cannot bring back a removed binding.
  let listing = 0;
  const reload = () => {
    const id = ++listing;
    void sync.listBindings().then(
      (views) => {
        if (id === listing) set({ ...state, loaded: true, views });
      },
      () => {
        if (id === listing) set({ ...state, loaded: true });
      },
    );
  };
  get.addFinalizer(sync.onBindingsChanged(reload));
  get.addFinalizer(
    sync.onStatus((status) =>
      set({
        ...state,
        views: state.views.map((view) =>
          view.binding.id === status.bindingId ? { ...view, status } : view,
        ),
      }),
    ),
  );
  get.addFinalizer(
    sync.onEvent((event) => set({ ...state, events: mergeSyncEvents(state.events, [event]) })),
  );
  void sync.listEvents().then(
    (events) => set({ ...state, events: mergeSyncEvents(events, state.events) }),
    () => undefined,
  );
  reload();
  return state;
}).pipe(Atom.withLabel("fwai-sync:desktop-bridge"));

const LOADING: DesktopSyncState = { ...NO_BRIDGE, available: true, loaded: false };

/** The local server runs sync; its stream keeps going while every window is closed. */
const serverSyncAtom = Atom.make((get): DesktopSyncState => {
  const environmentId = get(localEnvironmentIdAtom);
  if (environmentId === null) return LOADING;
  // A failed subscription retries on its own; until it answers, commands report their own errors.
  const result = get(fwaiSyncEnvironment.localSync({ environmentId, input: {} }));
  if (!AsyncResult.isSuccess(result)) return LOADING;
  const { snapshot, events } = result.value;
  return {
    available: true,
    loaded: true,
    views: snapshot.bindings,
    events,
    unavailableReason: snapshot.availability.available ? null : snapshot.availability.reason,
  };
}).pipe(Atom.withLabel("fwai-sync:desktop-server"));

/**
 * Bindings, their live statuses and recent events of this desktop, from whichever side runs
 * sync. Mounted while anything shows sync state; the subscription or bridge listeners go with it.
 */
export const desktopSyncAtom = Atom.make((get): DesktopSyncState => {
  if (desktopSyncBridge() === null) return NO_BRIDGE;
  return syncRunsInLocalServer() ? get(serverSyncAtom) : get(bridgeSyncAtom);
}).pipe(Atom.withLabel("fwai-sync:desktop"));

const QUIET = { reportFailure: false, reportDefect: false } as const;

async function localSyncCommand(input: FwaiLocalSyncCommand): Promise<FwaiLocalSyncCommandResult> {
  const environmentId = appAtomRegistry.get(localEnvironmentIdAtom);
  if (environmentId === null) {
    throw new Error((await getMessages())(msg("This environment is not connected.")));
  }
  const result = await runAtomCommand(
    appAtomRegistry,
    fwaiSyncEnvironment.localSyncCommand,
    { environmentId, input },
    QUIET,
  );
  if (result._tag === "Success") return result.value;
  const failure = squashAtomCommandFailure(result);
  throw failure instanceof Error ? failure : new Error(String(failure));
}

const runLocal = async (input: FwaiLocalSyncCommand) => {
  await localSyncCommand(input);
};

const serverSyncControl: FwaiSyncControl = {
  createBinding: async (input) => {
    const result = await localSyncCommand({ type: "create", input });
    if (result.type !== "binding") throw new Error((await getMessages())(msg("Try again.")));
    return result.view;
  },
  pauseBinding: (bindingId) => runLocal({ type: "pause", bindingId }),
  resumeBinding: (bindingId) => runLocal({ type: "resume", bindingId }),
  removeBinding: (bindingId) => runLocal({ type: "remove", bindingId }),
  setUploadLimit: (bindingId, bytesPerSecond) =>
    runLocal({ type: "setUploadLimit", bindingId, bytesPerSecond }),
  confirmDeletions: (bindingId) => runLocal({ type: "confirmDeletions", bindingId }),
  discardDeletions: (bindingId) => runLocal({ type: "discardDeletions", bindingId }),
  setDeletionGuard: (bindingId, guard) => runLocal({ type: "setDeletionGuard", bindingId, guard }),
  restoreConflictCopy: (bindingId, eventId) =>
    runLocal({ type: "restoreConflictCopy", bindingId, eventId }),
};

/** How this desktop steers its bindings, or null without the desktop bridge. */
export function desktopSyncControl(): FwaiSyncControl | null {
  const bridge = desktopSyncBridge();
  if (bridge === null) return null;
  return syncRunsInLocalServer() ? serverSyncControl : bridge;
}

export type SyncDialogRequest =
  | { readonly kind: "details"; readonly bindingId: string }
  /** A cloud binding another desktop holds, or one seen from a browser: read-only. */
  | {
      readonly kind: "remote";
      readonly environmentId: EnvironmentId;
      readonly bindingId: string;
    }
  | {
      readonly kind: "bind";
      readonly localPath?: string;
      readonly environmentId?: EnvironmentId;
      readonly projectId?: string;
    };

export const syncDialogAtom = Atom.make<SyncDialogRequest | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("fwai-sync:dialog"),
);

export function openSyncDialog(request: SyncDialogRequest): void {
  appAtomRegistry.set(syncDialogAtom, request);
}

export function closeSyncDialog(): void {
  appAtomRegistry.set(syncDialogAtom, null);
}
