import {
  type AgentRequest,
  EnvironmentId,
  type ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { Atom, AtomRegistry } from "effect/reactivity";
import { expect, it } from "vite-plus/test";

import type { EnvironmentThreadShell } from "../../state/models.ts";
import type { EnvironmentShellStatus } from "../../state/shell.ts";
import { createAgentUnreadAtoms } from "./agentUnread.ts";

const AGENT: ScopedThreadRef = {
  environmentId: EnvironmentId.make("laptop"),
  threadId: ThreadId.make("personal-agent-00000001-0000-4000-8000-000000000000"),
};
const at = (minute: number) => `2026-12-28T10:${String(minute).padStart(2, "0")}:00.000Z`;

/** The agent's window, its last run ended at `replied` and last looked at at `seen`. */
const window = (
  replied: number | null,
  seen: number,
  over: {
    readonly status?: string;
    readonly quiet?: boolean;
    /** The last reply the server names; null when it names none. */
    readonly said?: number | null;
  } = {},
) =>
  ({
    latestRun: {
      status: over.status ?? (replied === null ? "running" : "completed"),
      completedAt: replied === null ? null : at(replied),
    },
    lastVisitedAt: at(seen),
    source: {
      latestRunQuiet: over.quiet === true,
      ...(over.said === undefined
        ? {}
        : { fwaiAgentReplyAt: over.said === null ? null : DateTime.makeUnsafe(at(over.said)) }),
    },
  }) as unknown as EnvironmentThreadShell;

const request = (id: string, over: Partial<AgentRequest> = {}) =>
  ({ id, status: "pending", proposal: null, ...over }) as AgentRequest;

function follow(first: EnvironmentThreadShell | null, status: EnvironmentShellStatus = "live") {
  const registry = AtomRegistry.make();
  const shellAtom = Atom.make(first);
  const statusAtom = Atom.make(status);
  const agentStateAtom = Atom.make<{
    readonly agent: ScopedThreadRef | null;
    readonly inbox: ReadonlyArray<AgentRequest>;
    readonly loaded: boolean;
  }>({ agent: AGENT, inbox: [], loaded: false });
  const { arrivingAtom, shownArrivalAtom, unreadAtom } = createAgentUnreadAtoms({
    agentStateAtom,
    threadShellAtom: () => shellAtom,
    shellStatusAtom: () => statusAtom,
  });
  registry.mount(unreadAtom);
  return {
    now: () => ({ unread: registry.get(unreadAtom).unread, arriving: registry.get(arrivingAtom) }),
    waiting: () => registry.get(unreadAtom).waiting,
    inbox: (...inbox: ReadonlyArray<AgentRequest>) =>
      registry.set(agentStateAtom, { agent: AGENT, inbox, loaded: true }),
    shell: (next: EnvironmentThreadShell) => registry.set(shellAtom, next),
    status: (next: EnvironmentShellStatus) => registry.set(statusAtom, next),
    played: () => registry.set(shownArrivalAtom, registry.get(arrivingAtom)),
  };
}

it("shows what was unread at start without an arrival, also when it comes after the cached list", () => {
  const app = follow(window(1, 1), "cached");
  expect(app.now()).toEqual({ unread: false, arriving: 0 });
  app.shell(window(5, 1));
  app.status("live");
  expect(app.now()).toEqual({ unread: true, arriving: 0 });
});

it("plays each new reply once, a second one while the first is unread too", () => {
  const app = follow(window(1, 1));
  app.shell(window(null, 2));
  expect(app.now()).toEqual({ unread: false, arriving: 0 });
  app.shell(window(3, 2));
  expect(app.now()).toEqual({ unread: true, arriving: 1 });
  app.played();
  expect(app.now()).toEqual({ unread: true, arriving: 0 });
  app.shell(window(4, 2));
  expect(app.now()).toEqual({ unread: true, arriving: 2 });
});

it("clears when any device has seen it, and marked unread again is no arrival", () => {
  const app = follow(window(1, 1));
  app.shell(window(3, 2));
  app.shell(window(3, 4));
  expect(app.now()).toEqual({ unread: false, arriving: 0 });
  app.shell(window(3, 2));
  expect(app.now()).toEqual({ unread: true, arriving: 0 });
});

it.each([
  ["at work again", window(null, 2)],
  ["stopped", window(5, 2, { status: "interrupted" })],
  ["done with a check that said nothing", window(5, 2, { quiet: true })],
])("keeps an unseen reply unread with the agent %s", (_label, after) => {
  const app = follow(window(1, 1));
  app.shell(window(3, 2));
  app.played();
  app.shell(after);
  expect(app.now()).toEqual({ unread: true, arriving: 0 });
});

it("shows a reply the app never saw end, as the next run was queued by then, until it is seen", () => {
  const app = follow(window(null, 2, { said: 1 }));
  expect(app.now()).toEqual({ unread: false, arriving: 0 });
  app.shell(window(null, 2, { status: "queued", said: 3 }));
  expect(app.now()).toEqual({ unread: true, arriving: 1 });
  app.shell(window(null, 4, { said: 3 }));
  expect(app.now()).toEqual({ unread: false, arriving: 0 });
});

it("drops a reply the server says is gone, as after a rollback, but not one an older server hides", () => {
  const app = follow(window(1, 1));
  app.shell(window(3, 2));
  app.shell(window(null, 2));
  expect(app.now().unread).toBe(true);
  app.shell(window(null, 2, { said: null }));
  expect(app.now().unread).toBe(false);
});

it("shows a reply from before the app opened with the agent at work again, without an arrival", () => {
  expect(follow(window(null, 2, { said: 3 })).now()).toEqual({ unread: true, arriving: 0 });
});

it("plays a new request, not one that waited at start, and clears it once decided", () => {
  const app = follow(window(1, 1));
  app.inbox(request("a"));
  expect([app.waiting(), app.now().arriving]).toEqual([1, 0]);
  app.inbox(request("a"), request("b"));
  expect([app.waiting(), app.now().arriving]).toEqual([2, 1]);
  app.inbox(request("a"), request("b", { submitted: {} as never }));
  expect([app.waiting(), app.now().arriving]).toEqual([1, 0]);
  // A decision that did not go through waits again, which is no news.
  app.inbox(request("a"), request("b"));
  expect([app.waiting(), app.now().arriving]).toEqual([2, 0]);
});

it("keeps a request and an unread reply apart: each clears on its own", () => {
  const app = follow(window(1, 1));
  app.inbox();
  app.shell(window(3, 2));
  app.inbox(request("a"));
  expect(app.now()).toEqual({ unread: true, arriving: 2 });
  app.shell(window(3, 4));
  expect([app.waiting(), app.now()]).toEqual([1, { unread: false, arriving: 2 }]);
  app.inbox();
  expect([app.waiting(), app.now()]).toEqual([0, { unread: false, arriving: 0 }]);
});
