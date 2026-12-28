import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  workspaceConnectionStatusPresentation,
  type WorkspaceEnvironment,
  type WorkspaceState,
} from "../workspace.ts";
import { fwaiStatusDelayMs } from "./fwaiConnectionStatusDelay.ts";

const HEADER_DELAY_MS = 800;

/** A cold start: no machine is ready yet and the first shells synchronize. */
const starting: WorkspaceState = {
  isLoadingConnections: false,
  hasConnections: true,
  hasReadyEnvironment: false,
  hasConnectingEnvironment: true,
  connectingEnvironments: [],
  connectionState: "connecting",
  connectionError: null,
  networkStatus: "online",
  hasLoadedShellSnapshot: true,
  hasPendingShellSnapshot: true,
  hasSyncingConnectedEnvironment: false,
  shellSnapshotError: null,
};

const delay = (state: WorkspaceState, syncingRows = false) => {
  const presentation = workspaceConnectionStatusPresentation(state, undefined, syncingRows);
  expect(presentation).not.toBeNull();
  return fwaiStatusDelayMs(state, presentation, HEADER_DELAY_MS);
};

describe("fwaiStatusDelayMs", () => {
  it("waits 3.5 s before a sync shows over rows from the device cache", () => {
    expect(delay(starting)).toBe(3_500);
    const ready = { ...starting, hasReadyEnvironment: true, hasConnectingEnvironment: false };
    expect(delay(ready, true)).toBe(3_500);
  });

  it("waits 3.5 s again after the app comes back during a sync", () => {
    const presentation = workspaceConnectionStatusPresentation(starting);
    expect(
      fwaiStatusDelayMs(starting, presentation, HEADER_DELAY_MS, {
        since: 1_000,
        resumedAt: 60_000,
      }),
    ).toBe(62_500);
    expect(
      fwaiStatusDelayMs(starting, presentation, HEADER_DELAY_MS, { since: 1_000, resumedAt: 500 }),
    ).toBe(3_500);
  });

  it("never shows a sync that ends when the 3 s LAN probe times out", () => {
    const presentation = workspaceConnectionStatusPresentation(starting);
    // Measured on return to the foreground: the status ends 3.0–3.1 s after the app came back.
    const endsAfterResume = 3_100;
    const shownAt = (since: number, resumedAt: number) =>
      since + fwaiStatusDelayMs(starting, presentation, HEADER_DELAY_MS, { since, resumedAt });
    expect(shownAt(10_000, 10_000)).toBeGreaterThan(10_000 + endsAfterResume);
    expect(shownAt(1_000, 60_000)).toBeGreaterThan(60_000 + endsAfterResume);
    expect(shownAt(10_000, 9_000)).toBeGreaterThan(10_000 + endsAfterResume);
  });

  it("shows loading as before when there are no rows yet", () => {
    expect(delay({ ...starting, hasLoadedShellSnapshot: false })).toBe(HEADER_DELAY_MS);
  });

  it("waits 3.5 s before reconnecting shows, also after a machine failed", () => {
    const environment: WorkspaceEnvironment = {
      environmentId: EnvironmentId.make("b"),
      environmentLabel: "Mac mini",
      displayUrl: "http://mac-mini.local",
      isRelayManaged: false,
      isEnabled: true,
      isPinned: false,
      connectionState: "reconnecting",
      connectionError: "Timed out",
      connectionErrorTraceId: null,
    };
    const reconnecting = {
      ...starting,
      connectingEnvironments: [environment],
      connectionError: "Timed out",
    };
    expect(workspaceConnectionStatusPresentation(reconnecting)?.showsProgress).toBe(false);
    expect(delay(reconnecting)).toBe(3_500);
  });

  it("keeps offline and connection errors as they were", () => {
    expect(delay({ ...starting, networkStatus: "offline" })).toBe(HEADER_DELAY_MS);
    const failed = {
      ...starting,
      hasConnectingEnvironment: false,
      hasPendingShellSnapshot: false,
      connectionError: "Unauthorized",
    };
    expect(delay(failed)).toBe(HEADER_DELAY_MS);
  });
});
