// fwai: dev-only Agent tab fixture: localStorage `t3code:fwai-agent-fixture` = "1" (or "off"), then
// reload. "Personal agent" is the window, "Task ·" threads its tasks, "Subtask ·" the first task's,
// "[card]" in a title a confirm card; two requests wait. Every use checks `import.meta.env.DEV`
// itself, so a production build drops this module.
import { agentTabThreadKeys } from "@t3tools/client-runtime/fwai/agent-tab/agentTab";
import { parseThreadKey, threadKey } from "@t3tools/client-runtime/state/entities";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { AgentRequest, EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

const FIXTURE_KEY = "t3code:fwai-agent-fixture";

function readSwitch(): string | null {
  try {
    return window.localStorage.getItem(FIXTURE_KEY);
  } catch {
    return null;
  }
}

const FIXTURE_MODE = import.meta.env.DEV ? readSwitch() : null;
export const AGENT_FIXTURE_ON: boolean = FIXTURE_MODE === "1" || FIXTURE_MODE === "off";

const NAMES: Readonly<Record<string, string>> = {
  usr_fixture_alice: "Alice Chen",
  usr_fixture_bob: "Bob Park",
};

/** A fixture colleague's name; callers check `import.meta.env.DEV` so prod drops this module. */
export function agentFixtureName(accountId: string): string | undefined {
  return Object.hasOwn(NAMES, accountId) ? NAMES[accountId] : undefined;
}

const AGENT_TITLE = "Personal agent";

function asTaskOf(shell: EnvironmentThreadShell, parent: ScopedThreadRef): EnvironmentThreadShell {
  return {
    ...shell,
    lineage: {
      ...shell.lineage,
      parentThreadId: parent.threadId,
      relationshipToParent: "subagent",
    },
  };
}

/** The local shells with the fixture's lineage: tasks under the agent, subtasks under a task. */
export function fixtureShellsAtom(live: Atom.Atom<ReadonlyArray<EnvironmentThreadShell>>) {
  return Atom.make((get) => {
    const shells = get(live);
    const agent = shells.find((shell) => shell.title === AGENT_TITLE);
    if (agent === undefined) return shells;
    const firstTask = shells.find((shell) => shell.title.startsWith("Task · "));
    return shells.map((shell) => {
      if (shell.title.startsWith("Task · ")) {
        return asTaskOf(shell, { environmentId: agent.environmentId, threadId: agent.id });
      }
      if (shell.title.startsWith("Subtask · ") && firstTask !== undefined) {
        return asTaskOf(shell, { environmentId: firstTask.environmentId, threadId: firstTask.id });
      }
      return shell;
    });
  });
}

const request = (input: {
  readonly id: string;
  readonly from: string;
  readonly title: string;
  readonly body: string;
  readonly minutesAgo: number;
}): AgentRequest => {
  const at = new Date(Date.now() - input.minutesAgo * 60_000).toISOString();
  return {
    id: input.id,
    organizationId: "org_fixture",
    from: {
      accountId: input.from,
      environmentId: "fixture-colleague",
      threadId: `fixture-${input.id}`,
      threadTitle: input.title,
    },
    toAccountId: "usr_fixture_me",
    body: input.body,
    context: null,
    status: "pending",
    proposal: null,
    decision: null,
    execution: null,
    reply: null,
    forwardedFrom: null,
    forwardedTo: null,
    createdAt: at,
    updatedAt: at,
    expiresAt: new Date(Date.now() + 7 * 86_400_000).toISOString(),
  } as unknown as AgentRequest;
};

const requests = (): ReadonlyArray<AgentRequest> => [
  request({
    id: "fixture-req-1",
    from: "usr_fixture_alice",
    // oxlint-disable-next-line t3code/no-untranslated-copy -- a colleague's words, user content
    title: "Release checklist",
    body: "Which build of the desktop app went to staging yesterday, and did the signing step pass on the Mac runner?",
    minutesAgo: 12,
  }),
  request({
    id: "fixture-req-2",
    from: "usr_fixture_bob",
    // oxlint-disable-next-line t3code/no-untranslated-copy -- a colleague's words, user content
    title: "Relay migration",
    body: "Can you share the thread where you moved the relay to Node? I want to reuse the rollback steps.",
    minutesAgo: 95,
  }),
];

/** The relay state the fixture stands in for: its agent and two requests. */
export function fixtureAgentStateAtom(shells: Atom.Atom<ReadonlyArray<EnvironmentThreadShell>>) {
  const inbox = requests();
  return Atom.make((get) => {
    const agent =
      FIXTURE_MODE === "off" ? undefined : get(shells).find((shell) => shell.title === AGENT_TITLE);
    return {
      inbox,
      agent:
        agent === undefined
          ? null
          : {
              environmentId: agent.environmentId,
              threadId: agent.id,
              enabledAt: agent.createdAt,
            },
      // Like the relay, the agent is known once read: here, once its thread's shell arrived.
      loaded: FIXTURE_MODE === "off" || agent !== undefined,
      failed: false,
    };
  });
}

/** Descendants asking for an approval or an answer, by the fixture's lineage. */
export function fixtureChildInputsAtom(shells: Atom.Atom<ReadonlyArray<EnvironmentThreadShell>>) {
  const family = Atom.family((key: string) =>
    Atom.make((get) => {
      const all = get(shells);
      const keys = agentTabThreadKeys(parseThreadKey(key), all);
      return all.filter((shell) => {
        const shellKey = threadKey({ environmentId: shell.environmentId, threadId: shell.id });
        return (
          shellKey !== key &&
          keys.has(shellKey) &&
          (shell.hasPendingApprovals || shell.hasPendingUserInput)
        );
      });
    }),
  );
  return (ref: ScopedThreadRef) => family(threadKey(ref));
}

/** Confirm cards held by the fixture's "[card]" threads, without a pending request of their own. */
export function fixtureConfirmCardsAtom(shells: Atom.Atom<ReadonlyArray<EnvironmentThreadShell>>) {
  return Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) =>
      get(shells)
        .filter((shell) => shell.environmentId === environmentId && shell.title.includes("[card]"))
        .map((shell) => ({ threadId: shell.id })),
    ),
  );
}
