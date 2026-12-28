import { act, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import type { WorkspaceConnectionStatusPresentation } from "../features/home/workspace-connection-status";
import type { WorkspaceState } from "../state/workspaceModel";
import { useFwaiMinimumShownStatus } from "./fwaiStatusHold";

const syncing: WorkspaceConnectionStatusPresentation = {
  label: "Syncing threads…",
  showsProgress: true,
  syncing: true,
};

/** Rows from the device cache are on screen while a machine checks in. */
const cachedSync: WorkspaceState = {
  isLoadingConnections: false,
  hasConnections: true,
  hasReadyEnvironment: true,
  hasConnectingEnvironment: true,
  connectingEnvironments: [],
  connectionState: "connected",
  connectionError: null,
  networkStatus: "online",
  hasLoadedShellSnapshot: true,
  hasPendingShellSnapshot: true,
  hasSyncingConnectedEnvironment: true,
  shellSnapshotError: null,
};

type Shown = WorkspaceConnectionStatusPresentation & { readonly fadeIn: boolean };

function setup() {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  let latest: Shown | null = null;
  function Probe(props: {
    status: Shown | null;
    state: WorkspaceState;
    presentation: WorkspaceConnectionStatusPresentation | null;
  }) {
    const status = useFwaiMinimumShownStatus(props.status, props.state, props.presentation, 250);
    useLayoutEffect(() => {
      latest = status;
    });
    return null;
  }
  const root = createRoot(document.createElement("div"));
  return {
    get latest() {
      return latest;
    },
    show(
      status: Shown | null,
      state: WorkspaceState = cachedSync,
      presentation: WorkspaceConnectionStatusPresentation | null = status,
    ) {
      act(() => root.render(<Probe status={status} state={state} presentation={presentation} />));
    },
    advance(ms: number) {
      act(() => vi.advanceTimersByTime(ms));
    },
    [Symbol.dispose]() {
      act(() => root.unmount());
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

it("keeps a cached sync status a second when it ends just after the delay", () => {
  using header = setup();
  header.show(null);
  // Shown at 3.5 s; the stalled machine's timeout ends the sync 50 ms later.
  header.show({ ...syncing, fadeIn: false });
  header.advance(50);
  header.show(null);
  expect(header.latest?.label).toBe("Syncing threads…");
  header.advance(949);
  expect(header.latest?.label).toBe("Syncing threads…");
  header.advance(1);
  expect(header.latest).toBeNull();
});

it("clears at once when the status ran longer than the minimum", () => {
  using header = setup();
  header.show({ ...syncing, fadeIn: false });
  header.advance(2_000);
  header.show(null);
  expect(header.latest).toBeNull();
});

it("does not hold statuses shown without cached rows", () => {
  using header = setup();
  const loading = { ...cachedSync, hasLoadedShellSnapshot: false };
  header.show({ ...syncing, fadeIn: false }, loading);
  header.show(null, loading);
  expect(header.latest).toBeNull();
});

it("finishes the fade of a held status that was still fading in", () => {
  using header = setup();
  header.show({ ...syncing, fadeIn: true });
  header.show(null);
  expect(header.latest?.fadeIn).toBe(true);
  header.advance(250);
  expect(header.latest?.fadeIn).toBe(false);
  expect(header.latest?.label).toBe("Syncing threads…");
});

it("ends the hold when offline is waiting to show", () => {
  using header = setup();
  header.show({ ...syncing, fadeIn: false });
  header.advance(50);
  const offline = { ...cachedSync, networkStatus: "offline" as const };
  header.show(null, offline, { label: "Offline", showsProgress: false, syncing: false });
  expect(header.latest).toBeNull();
});
