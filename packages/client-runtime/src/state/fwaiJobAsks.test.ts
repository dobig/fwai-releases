import { EnvironmentId, type ServerConfig, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { Atom, AtomRegistry } from "effect/reactivity";
import { expect, it } from "vite-plus/test";

import { createJobAsksState, withoutCards, withoutListed } from "./fwaiJobAsks.ts";
import { presentThreadShell } from "./models.ts";
import { v2ThreadShell } from "./orchestrationV2TestFixtures.ts";

const environmentId = EnvironmentId.make("local");
const WINDOW = ThreadId.make("personal-agent-7d3c1a2e-58a1-4f8e-9c2b-1f0e6a9b4d21");
const parent = { environmentId, threadId: WINDOW };
const task = {
  ...presentThreadShell(environmentId, v2ThreadShell),
  id: ThreadId.make("task"),
  lineage: {
    ...v2ThreadShell.lineage,
    parentThreadId: WINDOW,
    relationshipToParent: "subagent" as const,
  },
};

/** Which children's cards the window leaves to the server's list. */
const listed = (given: { open?: boolean; server?: boolean; shared?: boolean }) => {
  const { open = true, server = true, shared = false } = given;
  const state = createJobAsksState({
    // Never answers: what counts is whether it is asked at all.
    runtime: Atom.runtime(Layer.effectDiscard(Effect.never)) as never,
    open,
    serverConfigAtom: () =>
      Atom.make({
        environment: {
          capabilities: server ? { botJobs: true, botJobAsks: true } : { botJobs: true },
        },
      } as unknown as ServerConfig),
    isSharedEnvironmentAtom: () => Atom.make(shared),
    childThreadInputsAtom: () => Atom.make([task]),
    threadShellAtom: (ref) => Atom.make(ref.threadId === task.id ? task : null),
    remoteAsksAtom: () => Atom.make([]),
    pendingRequestsAtom: () => Atom.make(null),
  });
  const registry = AtomRegistry.make();
  const children = registry.get(state.childrenAtom(parent));
  expect(registry.get(state.underAtom(parent))).toEqual([]);
  registry.dispose();
  return children;
};

it("changes nothing with the feature closed, on an older server or in a shared environment", () => {
  expect(listed({})).toEqual([task.id]);
  expect(listed({ open: false })).toEqual([]);
  expect(listed({ server: false })).toEqual([]);
  expect(listed({ shared: true })).toEqual([]);
});

it("takes off a thread's own cards only what the list has", () => {
  const entries = ["task", "other"].map((id) => ({
    thread: { environmentId, threadId: ThreadId.make(id) },
  }));
  expect(withoutListed(parent, entries, [])).toBe(entries);
  expect(withoutListed(parent, entries, [task.id])).toEqual([entries[1]]);
});

it("keeps the line about a child only while no card of its shows", () => {
  const remote = { ...task, environmentId: EnvironmentId.make("other"), id: ThreadId.make("far") };
  const ask = (id: string, kind: "question" | "secret", threadId = task.id) => ({
    environmentId: threadId === remote.id ? remote.environmentId : environmentId,
    ask: {
      id,
      threadId,
      title: "",
      above: [WINDOW],
      since: 1,
      what: kind === "secret" ? { kind, item: {} as never } : { kind },
    },
  });
  const plain = { environmentId, threadId: ThreadId.make("plain") };
  const cards = (
    asks: ReadonlyArray<ReturnType<typeof ask>>,
    loaded: ReadonlyArray<string>,
    under = plain,
  ) => {
    const state = createJobAsksState({
      runtime: Atom.runtime(Layer.effectDiscard(Effect.never)) as never,
      open: true,
      serverConfigAtom: () => Atom.make(null),
      isSharedEnvironmentAtom: () => Atom.make(false),
      childThreadInputsAtom: () => Atom.make([]),
      threadShellAtom: () => Atom.make(null),
      remoteAsksAtom: () => Atom.make(asks),
      pendingRequestsAtom: () =>
        Atom.make({ approvals: [], userInputs: loaded.map((requestId) => ({ requestId })) }),
    });
    const registry = AtomRegistry.make();
    const lines = withoutCards([task, remote], registry.get(state.cardsAtom(under)));
    registry.dispose();
    return lines.map(({ id }) => id);
  };
  expect(cards([], [])).toEqual([task.id, remote.id]);
  expect(cards([ask("s", "secret", remote.id)], [])).toEqual([task.id]);
  expect(cards([ask("q", "question")], [])).toEqual([task.id, remote.id]);
  expect(cards([ask("q", "question")], ["q"])).toEqual([remote.id]);
  // In the Bot's window a card on its way has no line before it.
  expect(cards([ask("q", "question")], [], parent)).toEqual([remote.id]);
  expect(cards([], [], parent)).toEqual([task.id, remote.id]);
});
