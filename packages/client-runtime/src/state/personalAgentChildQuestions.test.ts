import {
  EnvironmentId,
  RuntimeRequestId,
  ThreadId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { threadKey } from "./entities.ts";
import { presentThreadShell } from "./models.ts";
import { v2ThreadShell } from "./orchestrationV2TestFixtures.ts";
import { createPersonalAgentChildQuestionsAtom } from "./personalAgent.ts";
import type { PendingThreadRequests, ThreadPendingUserInput } from "./threadRequests.ts";

const environmentId = EnvironmentId.make("local");
const agent = {
  environmentId,
  threadId: ThreadId.make("personal-agent-7d3c1a2e-58a1-4f8e-9c2b-1f0e6a9b4d21"),
};
const ordinary = { environmentId, threadId: ThreadId.make("ordinary") };

const question = (requestId: string): ThreadPendingUserInput => ({
  requestId: RuntimeRequestId.make(requestId),
  createdAt: "2026-12-23T00:00:00Z",
  questions: [
    {
      id: "pick",
      header: "Pick",
      question: "Which one?",
      options: [
        { label: "A", description: "First" },
        { label: "B", description: "Second" },
      ],
      multiSelect: false,
    },
  ],
  responseCapability: "live",
  dismissible: false,
});

const child = (id: string, overrides: { hasPendingUserInput?: boolean } = {}) => ({
  ...presentThreadShell(environmentId, v2ThreadShell),
  id: ThreadId.make(id),
  title: `Task ${id}`,
  hasPendingApprovals: false,
  hasPendingUserInput: overrides.hasPendingUserInput ?? true,
});

function setup() {
  const own = Atom.make(true);
  const children = Atom.make([child("one"), child("two")]);
  const details = Atom.family((key: string) =>
    Atom.make<PendingThreadRequests | null>({ approvals: [], userInputs: [question(key)] }),
  );
  const readDetails = vi.fn((ref: ScopedThreadRef) => details(threadKey(ref)));
  const questionsAtom = createPersonalAgentChildQuestionsAtom({
    isOwnEnvironmentAtom: () => own,
    childThreadInputsAtom: () => children,
    pendingRequestsAtom: readDetails,
  });
  const registry = AtomRegistry.make();
  const unmount = registry.mount(questionsAtom(agent));
  const childKey = (id: string) => threadKey({ environmentId, threadId: ThreadId.make(id) });
  return {
    own,
    children,
    details,
    readDetails,
    questionsAtom,
    registry,
    unmount,
    childKey,
  };
}

it("lists each waiting task's question in the agent window", () => {
  const { questionsAtom, registry, unmount, childKey } = setup();
  const pending = registry.get(questionsAtom(agent));
  expect(
    pending.map((entry) => [entry.title, entry.thread.threadId, entry.userInput.requestId]),
  ).toEqual([
    ["Task one", "one", childKey("one")],
    ["Task two", "two", childKey("two")],
  ]);
  unmount();
  registry.dispose();
});

it("drops a question once it is answered anywhere and keeps the others", () => {
  const { questionsAtom, registry, details, unmount, childKey } = setup();
  const [, second] = registry.get(questionsAtom(agent));
  registry.set(details(childKey("one")), { approvals: [], userInputs: [] });
  expect(registry.get(questionsAtom(agent))).toEqual([second]);
  registry.set(details(childKey("two")), { approvals: [], userInputs: [] });
  expect(registry.get(questionsAtom(agent))).toEqual([]);
  unmount();
  registry.dispose();
});

it("loads details only for tasks waiting on an answer", () => {
  const { questionsAtom, registry, children, readDetails, unmount } = setup();
  readDetails.mockClear();
  registry.set(children, [child("one", { hasPendingUserInput: false }), child("two")]);
  expect(registry.get(questionsAtom(agent)).map((entry) => entry.title)).toEqual(["Task two"]);
  expect(readDetails.mock.calls.map(([ref]) => ref.threadId)).toEqual(["two"]);
  unmount();
  registry.dispose();
});

it("returns nothing for an ordinary thread, or a window in somebody else's environment", () => {
  const { own, questionsAtom, registry, readDetails, unmount } = setup();
  readDetails.mockClear();
  const unmountOrdinary = registry.mount(questionsAtom(ordinary));
  expect(registry.get(questionsAtom(ordinary))).toEqual([]);
  expect(questionsAtom(null)).toBe(questionsAtom(null));
  expect(registry.get(questionsAtom(null))).toEqual([]);
  expect(readDetails).not.toHaveBeenCalled();
  registry.set(own, false);
  expect(registry.get(questionsAtom(agent))).toEqual([]);
  unmountOrdinary();
  unmount();
  registry.dispose();
});
