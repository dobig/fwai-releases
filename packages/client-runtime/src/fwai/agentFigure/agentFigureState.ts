// fwai: the personal agent's figure, the same on every client: what it is doing, and when it rests.
import type { ScopedThreadRef } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import type { EnvironmentThreadShell } from "../../state/models.ts";
import { isThreadWorking } from "../../state/threadInbox.ts";
import { isPersonalAgentWindowThreadId } from "../personalAgentThreads.ts";

/** `live` is the 3D figure, which shrinks into the icon to rest; `static` is always the icon. */
export type AgentFigureMode = "live" | "static";
/** `float` stands over the app; `bar` is a small icon among the header's buttons. */
export type AgentFigurePlace = "float" | "bar";
export type AgentFigureMood = "awake" | "working" | "resting";

/** With nothing to do and nobody touching it, the figure falls asleep after this long. */
export const AGENT_FIGURE_REST_MS = 3 * 60_000;

export const agentFigureMood = (input: {
  readonly working: boolean;
  readonly rested: boolean;
}): AgentFigureMood => (input.working ? "working" : input.rested ? "resting" : "awake");

type FigureShell = Parameters<typeof isThreadWorking>[0] &
  Pick<EnvironmentThreadShell, "environmentId" | "id" | "lineage" | "delegatedFrom">;

/** The agent's own thread, a task that thread handed off, or work a colleague asked it for. */
function isAgentWork(shell: FigureShell, window: ScopedThreadRef): boolean {
  if (shell.environmentId === window.environmentId) {
    if (shell.id === window.threadId || shell.lineage.parentThreadId === window.threadId)
      return true;
    if (shell.id.startsWith("personal-agent-") && !isPersonalAgentWindowThreadId(shell.id))
      return true;
  }
  return (
    shell.delegatedFrom?.threadId === window.threadId &&
    shell.delegatedFrom.environmentId === window.environmentId
  );
}

export const agentIsWorking = (
  shells: ReadonlyArray<FigureShell>,
  window: ScopedThreadRef,
): boolean => shells.some((shell) => isAgentWork(shell, window) && isThreadWorking(shell));

/** Whether the agent that is on has anything running; a boolean, so streaming replies notify nobody. */
export function createAgentWorkingAtom(input: {
  readonly agentAtom: Atom.Atom<ScopedThreadRef | null>;
  readonly threadShellsAtom: Atom.Atom<ReadonlyArray<EnvironmentThreadShell>>;
}): Atom.Atom<boolean> {
  return Atom.make((get) => {
    const agent = get(input.agentAtom);
    return agent !== null && agentIsWorking(get(input.threadShellsAtom), agent);
  }).pipe(Atom.withLabel("fwai-agent-working"));
}
