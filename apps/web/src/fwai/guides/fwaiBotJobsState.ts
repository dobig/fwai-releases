// fwai: whether the account's fwai Bot keeps jobs this app shows, for the guide that introduces them.
import { createAgentJobsAtom } from "@t3tools/client-runtime/fwai/guides/fwaiBotGuideChoice";
import type { EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { personalAgent } from "../../state/personalAgent";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { botJobs } from "../botJobs/botJobsState";
import { fwaiWebFeatureOpen } from "../fwaiFeatureEnvironment";

export const agentJobsAtom = createAgentJobsAtom({
  agentAtom: Atom.make((get) => get(personalAgent.stateValueAtom).agent),
  open: fwaiWebFeatureOpen("botJobs"),
  saidAtom: Atom.family((environmentId: EnvironmentId) =>
    Atom.make(
      (get) =>
        get(environmentPresentations.connectionPhaseAtom(environmentId)) === "connected" &&
        get(serverEnvironment.configValueAtom(environmentId)) !== null,
    ),
  ),
  availableAtom: botJobs.availableAtom,
});
