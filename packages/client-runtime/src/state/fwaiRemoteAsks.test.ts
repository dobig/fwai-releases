import { EnvironmentId, type ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { Atom, AtomRegistry } from "effect/reactivity";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { threadKey } from "./entities.ts";
import { createRemoteAsksAtom } from "./fwaiRemoteAsks.ts";
import type { EnvironmentThreadShell } from "./models.ts";
import { EMPTY_ENVIRONMENT_THREAD_STATE, type EnvironmentThreadState } from "./threadState.ts";

const HERE = EnvironmentId.make("here");
const FAR = EnvironmentId.make("far");
const WINDOW = ThreadId.make("personal-agent-7d3c1a2e-58a1-4f8e-9c2b-1f0e6a9b4d21");
const at = (environmentId: EnvironmentId, id: string): ScopedThreadRef => ({
  environmentId,
  threadId: ThreadId.make(id),
});
const window = at(HERE, WINDOW);

type Thread = Record<string, unknown>;
/**
 * The window's task `local`, its task `remote` on the other computer, and that one's own `deep`,
 * which asks for a code.
 */
const setup = (
  change: {
    readonly threads?: Record<string, Thread>;
    readonly runs?: Record<string, ReadonlyArray<Record<string, unknown>>>;
    readonly transfers?: Record<string, ReadonlyArray<Record<string, unknown>>>;
    readonly connected?: ReadonlyArray<EnvironmentId>;
    readonly more?: boolean;
    readonly open?: boolean;
    readonly missing?: string;
  } = {},
) => {
  const shells = new Map<string, EnvironmentThreadShell>();
  const states = new Map<string, Atom.Writable<EnvironmentThreadState>>();
  const add = (
    environmentId: EnvironmentId,
    id: string,
    parent: string | null,
    from?: ScopedThreadRef,
  ) => {
    const lineage = {
      parentThreadId: parent,
      relationshipToParent: parent === null ? null : "subagent",
    };
    shells.set(threadKey(at(environmentId, id)), {
      environmentId,
      id,
      title: `the ${id}`,
      lineage,
      delegatedFrom: from ?? null,
      hasPendingUserInput: id === "deep",
      hasPendingApprovals: false,
    } as unknown as EnvironmentThreadShell);
    const state = (status: string): EnvironmentThreadState => ({
      ...EMPTY_ENVIRONMENT_THREAD_STATE,
      history: { ...EMPTY_ENVIRONMENT_THREAD_STATE.history, hasMoreHistory: change.more === true },
      data: Option.some({
        thread: { id, ...change.threads?.[id] },
        runs: change.runs?.[id] ?? [{ id: "run", status: "running" }],
        contextTransfers: change.transfers?.[id] ?? [],
        turnItems:
          id !== "deep"
            ? []
            : [
                {
                  id: "code",
                  type: "secret_request",
                  threadId: id,
                  runId: "run",
                  label: "Code",
                  secretStatus: status,
                  startedAt: null,
                  updatedAt: DateTime.makeUnsafe(5),
                },
              ],
      } as never),
    });
    states.set(threadKey(at(environmentId, id)), Atom.make(state("pending")));
    return (status: string) => {
      registry.set(states.get(threadKey(at(environmentId, id)))!, state(status));
      registry.set(
        asking,
        status === "pending" ? [shells.get(threadKey(at(environmentId, id)))!] : [],
      );
    };
  };
  const registry = AtomRegistry.make();
  const asking = Atom.make<ReadonlyArray<EnvironmentThreadShell>>([]);
  add(HERE, "local", WINDOW);
  add(FAR, "remote", null, at(HERE, "local"));
  const set = add(FAR, "deep", "remote");
  registry.set(asking, [shells.get(threadKey(at(FAR, "deep")))!]);
  const connected = Atom.make<ReadonlyArray<EnvironmentId>>(change.connected ?? [HERE, FAR]);
  const asksAtom = createRemoteAsksAtom({
    open: change.open ?? true,
    isOwnConnectedEnvironmentAtom: (id) => Atom.make((get) => get(connected).includes(id)),
    childThreadInputsAtom: () => asking,
    threadShellAtom: (ref) =>
      Atom.make(ref.threadId === change.missing ? null : (shells.get(threadKey(ref)) ?? null)),
    threadStateAtom: (ref) => states.get(threadKey(ref))!,
  });
  const shown = (ref: ScopedThreadRef) => {
    const atom = asksAtom(ref);
    registry.mount(atom);
    return () => registry.get(atom);
  };
  return {
    set,
    shown,
    connect: (ids: ReadonlyArray<EnvironmentId>) => registry.set(connected, ids),
  };
};

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe("a code a task on another computer of the user's asks for", () => {
  it("shows in every thread above it, and is answered on that computer", () => {
    const { shown } = setup();
    for (const ref of [window, at(HERE, "local"), at(FAR, "remote")]) {
      expect(shown(ref)()).toEqual([
        {
          environmentId: FAR,
          ask: expect.objectContaining({
            id: "code",
            threadId: "deep",
            title: "the deep",
            task: "the local",
            above: ["remote", "local", WINDOW],
            what: { kind: "secret", item: expect.objectContaining({ label: "Code" }) },
          }),
        },
      ]);
    }
  });

  it("is said to be filled in for a moment, then goes", () => {
    const { set, shown } = setup();
    const inWindow = shown(window);
    expect(inWindow()[0]?.ask.ended).toBeUndefined();
    set("saved");
    expect(inWindow().map(({ ask }) => ask.ended?.as)).toEqual(["saved"]);
    vi.advanceTimersByTime(61_000);
    expect(inWindow()).toEqual([]);
  });

  it("goes with the connection and comes back with it", () => {
    const { connect, shown } = setup();
    const inWindow = shown(window);
    connect([HERE]);
    expect(inWindow()).toEqual([]);
    connect([HERE, FAR]);
    expect(inWindow()).toHaveLength(1);
  });

  const run = { id: "run", status: "running" };
  it.each<readonly [string, Parameters<typeof setup>[0]]>([
    ["the feature closed", { open: false }],
    ["a shared or unconnected computer", { connected: [HERE] }],
    ["the window's computer shared", { connected: [FAR] }],
    ["a thread between that is gone", { missing: "remote" }],
    ["a live share", { threads: { deep: { shares: [{ status: "active" }] } } }],
    ["a share further up", { threads: { local: { shares: [{ status: "active" }] } } }],
    ["a guest link", { threads: { remote: { guestShare: {} } } }],
    ["a group's work", { threads: { remote: { originBotDeliveryId: "group" } } }],
    ["a link with less access", { threads: { remote: { linkOrigin: { access: "standard" } } } }],
    ["a colleague's request", { threads: { deep: { originAgentRequestId: "request" } } }],
    ["a colleague's run in it", { runs: { remote: [{ ...run, actingAccountId: "bob" }] } }],
    [
      "words merged into it",
      { transfers: { deep: [{ type: "merge_back", targetThreadId: "deep" }] } },
    ],
    [
      "runs not loaded of one that was shared once",
      { more: true, threads: { remote: { shares: [{ status: "rejected" }] } } },
    ],
  ])("does not show with %s", (_, change) => {
    expect(setup(change).shown(window)()).toEqual([]);
  });
});
