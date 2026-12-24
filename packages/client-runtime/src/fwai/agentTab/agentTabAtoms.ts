// fwai: the Agent tab's atoms (dobig/fwai_code#757) for web, desktop and mobile, over the shells
// every listed environment already streams. The relay names the signed-in account's own agent,
// so a collaborator or a shared environment's member never sees someone else's.
import type {
  AgentEnvironmentRecord,
  AgentRequest,
  EnvironmentId,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { parseThreadKey, projectKey } from "../../state/entities.ts";
import type { EnvironmentProject, EnvironmentThreadShell } from "../../state/models.ts";
import { sameData } from "../../state/sameData.ts";
import { requestsAwaitingDecision } from "../../sharing/personalAgent.ts";
import {
  agentBadgeCount,
  agentConfirmCardWaits,
  agentDirectTasks,
  type AgentConfirmCard,
  type AgentConfirmCardWaits,
  agentTabThreadKeys,
  groupAgentTasks,
} from "./agentTab.ts";

export interface AgentTabAtomInputs {
  readonly agentStateAtom: Atom.Atom<{
    readonly agent: AgentEnvironmentRecord | null;
    readonly inbox: ReadonlyArray<AgentRequest>;
  }>;
  readonly threadShellsAtom: Atom.Atom<ReadonlyArray<EnvironmentThreadShell>>;
  /** Descendants asking their parent for an approval or an answer (`childThreadInputsAtom`). */
  readonly childThreadInputsAtom: (
    ref: ScopedThreadRef,
  ) => Atom.Atom<ReadonlyArray<EnvironmentThreadShell>>;
  /**
   * The confirm cards waiting in an environment (`fwaiConfirmCards.cards`), none in a shared one.
   * Read only for the environments the window's family runs in.
   */
  readonly confirmCardsAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<ReadonlyArray<Pick<AgentConfirmCard, "threadId" | "deliveryId">>>;
  readonly projectsAtom: Atom.Atom<ReadonlyArray<EnvironmentProject>>;
  readonly connectedEnvironmentIdsAtom: Atom.Atom<ReadonlyArray<EnvironmentId>>;
  /**
   * Keeps a thread's family in the shell rows while mounted (`threadFamilies.mountAtom`). Shells
   * leave idle subagents out, so without it finished tasks are missing after a reload.
   */
  readonly mountThreadFamilyAtom?: (ref: ScopedThreadRef) => Atom.Atom<unknown>;
}

const sameKeys = (left: ReadonlySet<string>, right: ReadonlySet<string>) =>
  left.size === right.size && [...left].every((key) => right.has(key));

const NO_ASKERS = Atom.make<ReadonlyArray<EnvironmentThreadShell>>([]);
const NO_SHELLS: ReadonlyArray<EnvironmentThreadShell> = [];

export function createAgentTabAtoms(input: AgentTabAtomInputs) {
  /** The agent's window, wherever it runs; null while it is off or not read yet. */
  const windowRefAtom = Atom.make((get): ScopedThreadRef | null => {
    const agent = get(input.agentStateAtom).agent;
    return agent === null ? null : { environmentId: agent.environmentId, threadId: agent.threadId };
  }).pipe(Atom.withEquality(sameData), Atom.withLabel("agent-tab:window"));

  /** The shells, with the window's family mounted while there is an agent; none without one. */
  const shellsAtom = Atom.make((get) => {
    const agent = get(windowRefAtom);
    if (agent === null) return NO_SHELLS;
    if (input.mountThreadFamilyAtom !== undefined) get.mount(input.mountThreadFamilyAtom(agent));
    return get(input.threadShellsAtom);
  }).pipe(Atom.withLabel("agent-tab:shells"));

  /** Keys of threads that keep the Agent tab selected. Lineage only: streaming keeps the set. */
  const threadKeysAtom = Atom.make((get) =>
    agentTabThreadKeys(get(windowRefAtom), get(shellsAtom)),
  ).pipe(Atom.withEquality(sameKeys), Atom.withLabel("agent-tab:thread-keys"));

  /** The environments the window's family runs in, whose confirm cards may wait on it. */
  const familyEnvironmentsAtom = Atom.make((get) =>
    [...new Set([...get(threadKeysAtom)].map((key) => parseThreadKey(key).environmentId))].sort(),
  ).pipe(Atom.withEquality(sameData), Atom.withLabel("agent-tab:family-environments"));

  const cardsAtom = Atom.make((get): ReadonlyArray<AgentConfirmCard> =>
    get(familyEnvironmentsAtom).flatMap((environmentId) =>
      get(input.confirmCardsAtom(environmentId)).map((card) => ({
        environmentId,
        threadId: card.threadId,
        deliveryId: card.deliveryId,
      })),
    ),
  ).pipe(Atom.withEquality(sameData), Atom.withLabel("agent-tab:confirm-cards"));

  /** Tasks waiting only on a confirm card show no pending request on their shells. */
  const cardWaitsAtom = Atom.make((get) =>
    agentConfirmCardWaits(get(windowRefAtom), get(shellsAtom), get(cardsAtom)),
  ).pipe(
    Atom.withEquality(
      (left: AgentConfirmCardWaits, right: AgentConfirmCardWaits) =>
        sameKeys(left.holders, right.holders) && sameKeys(left.tasks, right.tasks),
    ),
    Atom.withLabel("agent-tab:confirm-card-waits"),
  );

  const waitingRequestsAtom = Atom.make((get) =>
    requestsAwaitingDecision(get(input.agentStateAtom).inbox),
  ).pipe(Atom.withEquality(sameData), Atom.withLabel("agent-tab:waiting-requests"));

  const badgeCountAtom = Atom.make((get) => {
    const agent = get(windowRefAtom);
    return agentBadgeCount({
      requests: get(waitingRequestsAtom),
      askingThreads: get(agent === null ? NO_ASKERS : input.childThreadInputsAtom(agent)),
      cardHolders: get(cardWaitsAtom).holders,
    });
  }).pipe(Atom.withLabel("agent-tab:badge-count"));

  /**
   * The sidebar's groups, rows reduced to what they show, so a running task's ticks re-render
   * only when its status, title or time changes. Read while an Agent list is on screen.
   */
  const taskGroupsAtom = Atom.make((get) => {
    const projects = new Map(
      get(input.projectsAtom).map((project) => [
        projectKey({ environmentId: project.environmentId, projectId: project.id }),
        project.title,
      ]),
    );
    return groupAgentTasks({
      tasks: agentDirectTasks(get(windowRefAtom), get(shellsAtom)),
      requests: get(waitingRequestsAtom),
      connected: new Set(get(input.connectedEnvironmentIdsAtom)),
      cardTasks: get(cardWaitsAtom).tasks,
      projectTitle: (task) =>
        projects.get(
          projectKey({ environmentId: task.environmentId, projectId: task.projectId }),
        ) ?? null,
    });
  }).pipe(Atom.withEquality(sameData), Atom.withLabel("agent-tab:task-groups"));

  return { windowRefAtom, threadKeysAtom, waitingRequestsAtom, badgeCountAtom, taskGroupsAtom };
}
