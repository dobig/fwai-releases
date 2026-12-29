import { threadKey } from "@t3tools/client-runtime/state/entities";
import { createThreadVisitTracker } from "@t3tools/client-runtime/state/thread-visits";
import { EnvironmentId, type ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { Atom, AtomRegistry } from "effect/reactivity";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { showInFront, whileInFront } from "./fwaiThreadVisits";

const START = Date.UTC(2026, 11, 28, 10);
const at = (seconds: number) => new Date(START + seconds * 1000).toISOString();

interface Shell {
  readonly environmentId: EnvironmentId;
  readonly id: ThreadId;
  readonly updatedAt: string;
  readonly lastVisitedAt: string | null;
  readonly latestRun: { readonly completedAt: string | null } | null;
  readonly source?: { readonly fwaiAgentReplyAt?: DateTime.Utc | null };
}

/** The phone's tracker on one thread, whose screen is mounted for the whole test. */
function screen(id: string) {
  vi.useFakeTimers({ now: START });
  const ref: ScopedThreadRef = {
    environmentId: EnvironmentId.make("laptop"),
    threadId: ThreadId.make(id),
  };
  const registry = AtomRegistry.make();
  let seen: string | null = null;
  let shell: Omit<Shell, "environmentId" | "id" | "lastVisitedAt"> = {
    updatedAt: at(0),
    latestRun: { completedAt: at(0) },
  };
  const current = (): Shell => ({
    environmentId: ref.environmentId,
    id: ref.threadId,
    ...shell,
    lastVisitedAt: seen,
  });
  const shellAtom = Atom.make(current()).pipe(Atom.keepAlive);
  const send = () => registry.set(shellAtom, current());
  const visits: Array<{ readonly visitedAt: string; readonly opened?: true }> = [];
  const inFront = whileInFront(() => shellAtom);
  const tracker = createThreadVisitTracker({
    viewingAtom: Atom.make(true),
    threadShellAtom: (thread) => inFront(threadKey(thread)),
    sessionGenerationAtom: () => Atom.make(1),
    visit: {
      label: "visit",
      run: (_registry, { input }) =>
        Effect.sync(() => {
          visits.push({
            visitedAt: input.visitedAt,
            ...(input.opened === true ? { opened: true as const } : {}),
          });
          seen = input.visitedAt;
          send();
        }),
    },
  });
  registry.mount(tracker(ref));
  return {
    visits,
    seen: () => seen,
    front: () => showInFront(registry, threadKey(ref)),
    update: (next: typeof shell) => {
      shell = next;
      send();
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
});

it("opens once, sees nothing while covered, and sees what came once back in front", async () => {
  const thread = screen("thread-covered");
  const cover = thread.front();
  await vi.runAllTimersAsync();
  expect(thread.visits).toEqual([{ visitedAt: at(0), opened: true }]);

  // A task opened from the conversation covers it, and the conversation replies meanwhile.
  cover();
  vi.setSystemTime(START + 20_000);
  thread.update({ updatedAt: at(20), latestRun: { completedAt: at(20) } });
  await vi.runAllTimersAsync();
  expect(thread.visits).toHaveLength(1);
  expect(thread.seen()).toBe(at(0));

  vi.setSystemTime(START + 25_000);
  thread.front();
  await vi.runAllTimersAsync();
  expect(thread.visits).toEqual([{ visitedAt: at(0), opened: true }, { visitedAt: at(20) }]);
});

it("sees at once a reply the agent's next run already hides, as it does any reply", async () => {
  const thread = screen("personal-agent-00000001-0000-4000-8000-000000000000");
  const cover = thread.front();
  await vi.runAllTimersAsync();
  cover();
  vi.setSystemTime(START + 20_000);
  thread.update({
    updatedAt: at(20),
    latestRun: { completedAt: null },
    source: { fwaiAgentReplyAt: DateTime.makeUnsafe(at(20)) },
  });

  vi.setSystemTime(START + 25_000);
  thread.front();
  await Promise.resolve();
  expect(thread.visits.at(-1)).toEqual({ visitedAt: at(20) });
});
