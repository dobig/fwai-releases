import { EnvironmentId, type OrchestrationV2ShellSnapshot, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type SupervisorConnectionState,
} from "../../connection/model.ts";
import type { EnvironmentCatalogState } from "../connections.ts";
import { v2ShellSnapshot, v2ThreadShell } from "../orchestrationV2TestFixtures.ts";
import { createSteadyShellAtoms, EMPTY_SHELL_STATE, type EnvironmentShellState } from "../shell.ts";
import { SYNCING_SHOW_DELAY_MS } from "../steadyShells.ts";
import {
  createFwaiSteadyShellAtoms,
  EMPTY_FWAI_STEADY_SHELLS_STATE,
  type FwaiSteadyShellInput,
  stepFwaiSteadyShells,
} from "./fwaiSteadyShells.ts";

const A = EnvironmentId.make("a");
const B = EnvironmentId.make("b");

type Thread = OrchestrationV2ShellSnapshot["threads"][number];
const thread = (id: string, updatedAt = v2ThreadShell.updatedAt): Thread => ({
  ...v2ThreadShell,
  id: ThreadId.make(id),
  title: id,
  updatedAt,
});
const rows = (snapshotSequence: number, threads: ReadonlyArray<Thread> = []) => ({
  ...v2ShellSnapshot,
  snapshotSequence,
  threads,
});
const input = (
  environmentId: EnvironmentId,
  snapshot: OrchestrationV2ShellSnapshot,
  status: FwaiSteadyShellInput["status"],
  generation = 0,
  rowActions = 0,
): FwaiSteadyShellInput => ({
  environmentId,
  snapshot,
  serverSequence: snapshot.snapshotSequence,
  status,
  generation,
  active: true,
  rowActions,
  confirmedResumes: 0,
});

describe("stepFwaiSteadyShells", () => {
  it("holds a replay until a server snapshot comes or the environment is live", () => {
    const [cached, replayed, fromServer, live] = [rows(1), rows(2), rows(3), rows(4)];
    let state = stepFwaiSteadyShells(EMPTY_FWAI_STEADY_SHELLS_STATE, [input(A, cached, "cached")]);
    state = stepFwaiSteadyShells(state, [input(A, replayed, "synchronizing")]);
    expect(state.shells.get(A)?.shown).toBe(cached);
    state = stepFwaiSteadyShells(state, [input(A, fromServer, "synchronizing", 1)]);
    expect(state.shells.get(A)?.shown).toBe(fromServer);
    state = stepFwaiSteadyShells(state, [input(A, live, "live", 1)]);
    expect(state.shells.get(A)?.shown).toBe(live);
  });

  it("follows a replay once the user moves or removes a row there", () => {
    const [cached, replayed, archived] = [rows(1), rows(2), rows(3)];
    let state = stepFwaiSteadyShells(EMPTY_FWAI_STEADY_SHELLS_STATE, [input(A, cached, "cached")]);
    state = stepFwaiSteadyShells(state, [input(A, replayed, "synchronizing", 0, 1)]);
    expect(state.shells.get(A)?.shown).toBe(replayed);
    state = stepFwaiSteadyShells(state, [input(A, archived, "synchronizing", 0, 1)]);
    expect(state.shells.get(A)?.shown).toBe(archived);
  });

  it("does not hold for a scroll while no list is on screen", () => {
    const [before, after] = [rows(1), rows(2)];
    let state = stepFwaiSteadyShells(EMPTY_FWAI_STEADY_SHELLS_STATE, [input(A, before, "live")]);
    state = stepFwaiSteadyShells(state, [input(A, after, "live")], {
      foreground: 0,
      requests: 0,
      onScreen: false,
      interacting: true,
    });
    expect(state.shells.get(A)?.shown).toBe(after);
  });
});

describe("createFwaiSteadyShellAtoms", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
  });
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  const entry = (environmentId: EnvironmentId) => ({
    target: new PrimaryConnectionTarget({
      environmentId,
      label: environmentId,
      httpBaseUrl: "https://example.test",
      wsBaseUrl: "wss://example.test",
    }),
    enabled: true,
    profile: Option.none(),
  });
  const connection = (phase: "connecting" | "connected") =>
    AsyncResult.success<SupervisorConnectionState>({
      ...AVAILABLE_CONNECTION_STATE,
      desired: true,
      phase,
      attempt: phase === "connecting" ? 1 : 0,
    });

  /** A and B start from the device cache, both connecting. */
  const setup = (cached: ReadonlyMap<EnvironmentId, OrchestrationV2ShellSnapshot>) => {
    const catalog = Atom.make<EnvironmentCatalogState>({
      isReady: true,
      entries: new Map([
        [A, entry(A)],
        [B, entry(B)],
      ]),
    });
    const snapshots = Atom.family((environmentId: EnvironmentId) =>
      Atom.make<OrchestrationV2ShellSnapshot | null>(cached.get(environmentId) ?? null),
    );
    const shellStates = Atom.family((_: EnvironmentId) =>
      Atom.make<EnvironmentShellState>({ ...EMPTY_SHELL_STATE, status: "cached" }),
    );
    const connections = Atom.family((_: EnvironmentId) => Atom.make(connection("connecting")));
    const interacting = Atom.make(false);
    const steady = createFwaiSteadyShellAtoms({
      catalogValueAtom: catalog,
      snapshotAtom: snapshots,
      shellStateAtom: shellStates,
      rowActionsAtom: Atom.family((_: EnvironmentId) => Atom.make(0)),
      connectionStateAtom: connections,
      serverConfigValueAtom: Atom.family((_: EnvironmentId) => Atom.make(null)),
      interactingAtom: interacting,
    });
    const registry = AtomRegistry.make();
    const releases = [
      registry.mount(steady.snapshotAtom(A)),
      registry.mount(steady.snapshotAtom(B)),
      registry.mount(steady.staleRowEnvironmentIdsAtom),
      registry.mount(steady.syncingEnvironmentIdsAtom),
    ];
    /** The environment's server rows arrive and it is live. */
    const arrive = (environmentId: EnvironmentId, snapshot: OrchestrationV2ShellSnapshot) => {
      registry.set(connections(environmentId), connection("connected"));
      registry.set(snapshots(environmentId), snapshot);
      registry.set(shellStates(environmentId), {
        ...EMPTY_SHELL_STATE,
        status: "live",
        generation: registry.get(shellStates(environmentId)).generation + 1,
      });
    };
    return {
      registry,
      steady,
      interacting,
      arrive,
      release: () => releases.forEach((release) => release()),
    };
  };

  it("is what state/shell gives the clients", () => {
    expect(createSteadyShellAtoms).toBe(createFwaiSteadyShellAtoms);
  });

  it("shows a machine's new rows at once while another one never answers", () => {
    const cachedA = rows(1, [thread("a-old")]);
    const cachedB = rows(2, [thread("b-old")]);
    const { registry, steady, arrive, release } = setup(
      new Map([
        [A, cachedA],
        [B, cachedB],
      ]),
    );
    expect(registry.get(steady.snapshotAtom(A))).toBe(cachedA);

    const liveA = rows(3, [thread("a-new"), thread("a-old")]);
    arrive(A, liveA);
    // No timer runs: A's rows show in the same update that brought them.
    expect(registry.get(steady.snapshotAtom(A))).toBe(liveA);
    expect(registry.get(steady.snapshotAtom(B))).toBe(cachedB);
    expect(registry.get(steady.holdingAtom)).toBe(false);

    // B stays silent for a minute; A keeps following its server, and only B reads as syncing.
    vi.advanceTimersByTime(60_000);
    const laterA = rows(4, [thread("a-newer"), ...liveA.threads]);
    arrive(A, laterA);
    expect(registry.get(steady.snapshotAtom(A))).toBe(laterA);
    expect([...registry.get(steady.syncingEnvironmentIdsAtom)]).toEqual([B]);
    release();
  });

  it("keeps the order while the user scrolls, and shows the latest when they let go", () => {
    const [x, y] = [
      thread("x", DateTime.makeUnsafe("2026-12-27T10:00:00.000Z")),
      thread("y", DateTime.makeUnsafe("2026-12-27T09:00:00.000Z")),
    ];
    const first = rows(1, [x, y]);
    const { registry, steady, interacting, arrive, release } = setup(new Map([[A, first]]));
    arrive(A, first);

    registry.set(interacting, true);
    // y gets a new message and would move above x.
    const moved = rows(2, [
      x,
      { ...y, updatedAt: DateTime.makeUnsafe("2026-12-27T11:00:00.000Z") },
    ]);
    arrive(A, moved);
    expect(registry.get(steady.snapshotAtom(A))).toBe(first);
    expect(registry.get(steady.holdingAtom)).toBe(true);
    // Held rows are current: they do not read as syncing.
    vi.advanceTimersByTime(SYNCING_SHOW_DELAY_MS);
    expect(registry.get(steady.syncingEnvironmentIdsAtom).has(A)).toBe(false);
    expect(registry.get(steady.staleRowEnvironmentIdsAtom).has(A)).toBe(false);

    const again = rows(3, [
      x,
      { ...y, updatedAt: DateTime.makeUnsafe("2026-12-27T11:05:00.000Z") },
    ]);
    arrive(A, again);
    expect(registry.get(steady.snapshotAtom(A))).toBe(first);

    registry.set(interacting, false);
    expect(registry.get(steady.snapshotAtom(A))).toBe(again);
    expect(registry.get(steady.holdingAtom)).toBe(false);
    release();
  });

  it("shows the latest rows during a scroll when an action asks for them", () => {
    const first = rows(1, [thread("x")]);
    const { registry, steady, interacting, arrive, release } = setup(new Map([[A, first]]));
    arrive(A, first);
    registry.set(interacting, true);
    const next = rows(2, [thread("x"), thread("y")]);
    arrive(A, next);
    expect(registry.get(steady.snapshotAtom(A))).toBe(first);
    registry.update(steady.latestRequestsAtom, (count) => count + 1);
    expect(registry.get(steady.snapshotAtom(A))).toBe(next);
    release();
  });
});
