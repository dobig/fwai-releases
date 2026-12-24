import {
  EnvironmentId,
  ProjectId,
  RunId,
  ThreadId,
  type AgentEnvironmentRecord,
  type AgentRequest,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import { threadKey } from "../../state/entities.ts";
import { presentThreadShell, type EnvironmentThreadShell } from "../../state/models.ts";
import { v2ThreadShell } from "../../state/orchestrationV2TestFixtures.ts";
import { createAgentTabAtoms } from "./agentTabAtoms.ts";

const studio = EnvironmentId.make("studio");
const AGENT = { environmentId: studio, threadId: ThreadId.make("personal-agent-main") };
const AGENT_RECORD = {
  environmentId: studio,
  threadId: AGENT.threadId,
  enabledAt: "2026-12-23T10:00:00.000Z",
} as AgentEnvironmentRecord;

function shell(id: string, patch: Partial<OrchestrationV2ThreadShell> = {}) {
  const threadId = ThreadId.make(id);
  return presentThreadShell(
    studio,
    {
      ...v2ThreadShell,
      id: threadId,
      title: id,
      projectId: ProjectId.make("project-a"),
      lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
      latestRunId: RunId.make(`run-${id}`),
      activeRunId: null,
      status: "completed",
      latestRunCompletedAt: DateTime.makeUnsafe(Date.parse("2026-12-23T11:00:00.000Z")),
      ...patch,
    },
    null,
  );
}

function setup() {
  const window = shell("personal-agent-main");
  // A finished delegate_task child: the shell leaves idle subagents to the parent's family read.
  const finished = shell("finished task", {
    lineage: {
      rootThreadId: AGENT.threadId,
      parentThreadId: AGENT.threadId,
      relationshipToParent: "subagent",
    },
  });
  const agentState = Atom.make<{
    readonly agent: AgentEnvironmentRecord | null;
    readonly inbox: ReadonlyArray<AgentRequest>;
  }>({ agent: AGENT_RECORD, inbox: [] });
  const mounted = Atom.make(new Set<string>() as ReadonlySet<string>);
  let disposing = false;
  const mountFamily = Atom.family((key: string) =>
    Atom.make((get) => {
      const add = new Set<string>(get.registry.get(mounted)).add(key);
      get.registry.set(mounted, add);
      get.addFinalizer(() => {
        if (disposing) return;
        const next = new Set<string>(get.registry.get(mounted));
        next.delete(key);
        get.registry.set(mounted, next);
      });
      return null;
    }).pipe(Atom.setIdleTTL(0)),
  );
  const shells = Atom.make((get): ReadonlyArray<EnvironmentThreadShell> =>
    get(mounted).has(threadKey(AGENT)) ? [window, finished] : [window],
  );
  const childInputs = Atom.make<ReadonlyArray<EnvironmentThreadShell>>([]);
  const cards = Atom.make<ReadonlyArray<{ readonly threadId: ThreadId; deliveryId?: string }>>([]);
  const cardEnvironments = new Set<EnvironmentId>();
  const tab = createAgentTabAtoms({
    agentStateAtom: agentState,
    threadShellsAtom: shells,
    childThreadInputsAtom: () => childInputs,
    confirmCardsAtom: (environmentId) => {
      cardEnvironments.add(environmentId);
      return cards;
    },
    projectsAtom: Atom.make([]),
    connectedEnvironmentIdsAtom: Atom.make([studio]),
    mountThreadFamilyAtom: (ref) => mountFamily(threadKey(ref)),
  });
  const scheduled: Array<() => void> = [];
  const registry = AtomRegistry.make({
    scheduleTask: (task) => {
      scheduled.push(task);
      return () => {};
    },
  });
  const flush = () => {
    for (const task of scheduled.splice(0)) task();
  };
  const unmount = registry.mount(tab.threadKeysAtom);
  return {
    tab,
    registry,
    agentState,
    mounted,
    childInputs,
    cards,
    cardEnvironments,
    finished,
    flush,
    [Symbol.dispose]: () => {
      disposing = true;
      unmount();
      registry.dispose();
    },
  };
}

describe("Agent tab family", () => {
  it("reads the window's family while the agent is set, so finished tasks survive a reload", () => {
    using t = setup();
    expect(t.registry.get(t.mounted)).toEqual(new Set([threadKey(AGENT)]));
    expect(t.registry.get(t.tab.taskGroupsAtom).done.map((row) => row.title)).toEqual([
      "finished task",
    ]);
    expect(
      t.registry
        .get(t.tab.threadKeysAtom)
        .has(threadKey({ environmentId: studio, threadId: ThreadId.make("finished task") })),
    ).toBe(true);
  });

  it("counts a task waiting only on a confirm card, once with its own request", () => {
    using t = setup();
    const unmount = t.registry.mount(t.tab.badgeCountAtom);
    t.registry.set(t.cards, [
      { threadId: t.finished.id },
      { threadId: t.finished.id },
      { threadId: ThreadId.make("finished task"), deliveryId: "group-bot" },
    ]);
    expect(t.registry.get(t.tab.badgeCountAtom)).toBe(1);
    const groups = t.registry.get(t.tab.taskGroupsAtom);
    expect(groups.waiting).toMatchObject([{ title: "finished task", status: "approval" }]);
    expect(groups.done).toEqual([]);
    t.registry.set(t.childInputs, [t.finished]);
    expect(t.registry.get(t.tab.badgeCountAtom)).toBe(1);
    // Only the environments the window's family runs in are read.
    expect(t.cardEnvironments).toEqual(new Set([studio]));
    unmount();
  });

  it("lets the family go once the agent is off", () => {
    using t = setup();
    t.registry.set(t.agentState, { agent: null, inbox: [] });
    t.registry.get(t.tab.threadKeysAtom);
    t.flush();
    expect(t.registry.get(t.mounted).size).toBe(0);
    expect(t.registry.get(t.tab.threadKeysAtom).size).toBe(0);
  });
});
