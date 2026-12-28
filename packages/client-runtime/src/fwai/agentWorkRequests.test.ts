import { expect, it } from "@effect/vitest";
import { EnvironmentId, type FwaiConfirmCard, ThreadId } from "@t3tools/contracts";
import { Atom, AtomRegistry } from "effect/reactivity";

import type { EnvironmentThreadShell } from "../state/models.ts";
import { createAgentWorkAtoms } from "./agentWorkRequests.ts";

const env = (id: string) => EnvironmentId.make(id);
const HERE = env("here");
const MOVED_FROM = env("moved-from");
const SHARED = env("shared");
const window = { environmentId: HERE, threadId: ThreadId.make("personal-agent-window") };
const oldWindow = { environmentId: MOVED_FROM, threadId: ThreadId.make("personal-agent-old") };

const shell = (environmentId: EnvironmentId, id: string, agentWorkRequest?: true) =>
  ({
    environmentId,
    id,
    title: `title of ${id}`,
    source: {
      pendingRuntimeRequest: {
        kind: "command",
        ...(agentWorkRequest ? { agentWorkRequest } : {}),
      },
    },
  }) as unknown as EnvironmentThreadShell;

const shells = [
  shell(HERE, "plain"),
  shell(HERE, "work", true),
  shell(MOVED_FROM, "work-there", true),
  shell(SHARED, "someone-elses", true),
];
const card = (threadId: string, agentWorkRequest?: true) =>
  ({
    cardId: `card-${threadId}`,
    threadId,
    ...(agentWorkRequest ? { agentWorkRequest } : {}),
  }) as unknown as FwaiConfirmCard;
const cards: Readonly<Record<string, ReadonlyArray<FwaiConfirmCard>>> = {
  [HERE]: [card("plain"), card("work", true)],
  [MOVED_FROM]: [card("work-there", true)],
  [SHARED]: [card("someone-elses", true)],
};

it("shows colleagues' work in one window only, from every environment of the owner's own", () => {
  const windowAtom = Atom.make(window);
  const work = createAgentWorkAtoms({
    windowAtom,
    threadShellsAtom: Atom.make(shells),
    isOwnEnvironmentAtom: Atom.family((id: EnvironmentId) => Atom.make(id !== SHARED)),
    cardsAtom: Atom.family((id: EnvironmentId) => Atom.make(cards[id] ?? [])),
  });
  const registry = AtomRegistry.make();
  const seen = (ref: typeof window) => ({
    threads: registry.get(work.threadsAtom(ref)).map((thread) => thread.id),
    cards: registry
      .get(work.cardsAtom(ref))
      .map(({ environmentId, card: { threadId }, title }) => [environmentId, threadId, title]),
  });
  const all = {
    threads: ["work", "work-there"],
    cards: [
      [HERE, "work", "title of work"],
      [MOVED_FROM, "work-there", "title of work-there"],
    ],
  };
  const none = { threads: [], cards: [] };
  expect(seen(window)).toEqual(all);
  expect(seen(oldWindow)).toEqual(none);
  expect(seen({ environmentId: HERE, threadId: ThreadId.make("work") })).toEqual(none);
  registry.set(windowAtom, oldWindow);
  expect(seen(window)).toEqual(none);
  expect(seen(oldWindow)).toEqual(all);
});
