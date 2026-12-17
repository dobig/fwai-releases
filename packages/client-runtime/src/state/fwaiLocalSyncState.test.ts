import { describe, expect, it } from "@effect/vitest";
import type {
  FwaiLocalSyncSnapshot,
  FwaiSyncBindingStatus,
  FwaiSyncBindingView,
  FwaiSyncEvent,
} from "@t3tools/contracts";

import { applyFwaiLocalSyncInput, type FwaiLocalSyncState } from "./fwaiLocalSyncState.ts";

const view = (id: string, state: string) =>
  ({ binding: { id }, status: { bindingId: id, state } }) as unknown as FwaiSyncBindingView;
const status = (id: string, state: string) =>
  ({ bindingId: id, state }) as unknown as FwaiSyncBindingStatus;
const event = (id: string) =>
  ({ id, bindingId: "a", type: "conflict-resolved" }) as unknown as FwaiSyncEvent;
const snapshot = (bindings: ReadonlyArray<FwaiSyncBindingView>): FwaiLocalSyncSnapshot => ({
  availability: { available: true },
  bindings,
  accountEnvironmentId: null,
});

describe("the local server's cloud sync", () => {
  it("waits for a snapshot before it lands statuses and events", () => {
    expect(applyFwaiLocalSyncInput(null, { type: "status", status: status("a", "paused") })).toBe(
      null,
    );
    expect(applyFwaiLocalSyncInput(null, { type: "event", event: event("1") })).toBe(null);
  });

  it("updates one binding's status and keeps the others", () => {
    const start = applyFwaiLocalSyncInput(null, {
      type: "snapshot",
      snapshot: snapshot([view("a", "watching"), view("b", "watching")]),
    });
    const next = applyFwaiLocalSyncInput(start, {
      type: "status",
      status: status("b", "paused"),
    });
    expect(next?.snapshot.bindings.map((binding) => binding.status.state)).toEqual([
      "watching",
      "paused",
    ]);
  });

  it("keeps events across snapshots, history first and without duplicates", () => {
    let state: FwaiLocalSyncState | null = applyFwaiLocalSyncInput(null, {
      type: "snapshot",
      snapshot: snapshot([]),
    });
    state = applyFwaiLocalSyncInput(state, { type: "event", event: event("3") });
    state = applyFwaiLocalSyncInput(state, {
      type: "history",
      events: [event("1"), event("2"), event("3")],
    });
    state = applyFwaiLocalSyncInput(state, {
      type: "snapshot",
      snapshot: snapshot([view("a", "watching")]),
    });
    expect(state?.events.map((current) => current.id)).toEqual(["1", "2", "3"]);
    expect(state?.snapshot.bindings).toHaveLength(1);
  });

  it("carries the reason the server does not sync", () => {
    const state = applyFwaiLocalSyncInput(null, {
      type: "snapshot",
      snapshot: {
        availability: { available: false, reason: "Cloud sync is not available on Windows yet." },
        bindings: [],
        accountEnvironmentId: null,
      },
    });
    expect(state?.snapshot.availability).toEqual({
      available: false,
      reason: "Cloud sync is not available on Windows yet.",
    });
  });
});
