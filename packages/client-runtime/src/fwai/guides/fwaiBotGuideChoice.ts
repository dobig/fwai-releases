// fwai: which of fwai Bot's guides an account gets: the Bot's own, the one for its jobs, or both in
// one. Every client asks here, and nowhere else.
import type { EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import type { FeatureGuideHistory } from "./featureGuides.ts";

/** The marks. The guide that holds both has none of its own. */
export const FWAI_BOT_MARK = "fwai-bot";
/** A computer and a phone each have their own way through the jobs, so each shows it once. */
export const FWAI_BOT_JOBS_MARK = "fwai-bot-jobs";

/** `unknown` while its computer has not said; whoever waits for it then never gets two guides. */
export type AgentJobs = "on" | "off" | "unknown";

export function fwaiBotGuideFor(
  context: { readonly agentOn: boolean; readonly agentJobs: AgentJobs },
  marks: FeatureGuideHistory,
): "own" | "jobs" | "both" | null {
  if (!context.agentOn || context.agentJobs === "unknown") return null;
  if (marks.seen(FWAI_BOT_JOBS_MARK)) return null;
  // Met once is met everywhere. Whoever saw the jobs saw the Bot too, also when only that mark
  // reached the relay.
  const met = marks.seenAnywhere(FWAI_BOT_MARK) || marks.seenAnywhere(FWAI_BOT_JOBS_MARK);
  if (!met) return context.agentJobs === "on" ? "both" : "own";
  // Opened right after its own guide showed: the jobs wait until the app is next opened.
  return context.agentJobs === "on" && !marks.shownThisRun(FWAI_BOT_MARK) ? "jobs" : null;
}

/** Whether the Bot that is on keeps jobs, as this client may show them. */
export const createAgentJobsAtom = (input: {
  readonly agentAtom: Atom.Atom<{ readonly environmentId: EnvironmentId } | null>;
  /** Whether this build has the feature (`botJobs`). */
  readonly open: boolean;
  /** Its computer is connected and said what it can do. */
  readonly saidAtom: (environmentId: EnvironmentId) => Atom.Atom<boolean>;
  readonly availableAtom: (environmentId: EnvironmentId) => Atom.Atom<boolean>;
}): Atom.Atom<AgentJobs> =>
  Atom.make((get): AgentJobs => {
    if (!input.open) return "off";
    const agent = get(input.agentAtom);
    if (agent === null || !get(input.saidAtom(agent.environmentId))) return "unknown";
    return get(input.availableAtom(agent.environmentId)) ? "on" : "off";
  }).pipe(Atom.withLabel("fwai-bot-guide:agent-jobs"));
