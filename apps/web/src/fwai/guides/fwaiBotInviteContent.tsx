// fwai: the invite to turn fwai Bot on, on web and desktop: its picture and what its button does.
import { isSharedEnvironmentEntry } from "@t3tools/client-runtime/connection";
import { FWAI_BOT_INVITE_SCENE } from "@t3tools/client-runtime/fwai/guides/fwaiBotInvite";
import {
  FWAI_BOT_SET_UP_FIRST,
  FWAI_BOT_TURN_ON_FAILED,
  fwaiBotInviteNote,
  type FwaiBotObstacle,
  turnOnFwaiBot,
  type TurnOnFwaiBotPorts,
} from "@t3tools/client-runtime/fwai/guides/turnOnFwaiBot";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { AuthAccessWriteScope } from "@t3tools/contracts";
import { getMessages } from "gt-react";

import { toastManager } from "../../components/ui/toast";
import { getFwaiAccountSession } from "../../fwaiAccount/session";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { readEnvironmentProviders, readPrimaryEnvironmentId } from "../../state/environments";
import { personalAgent } from "../../state/personalAgent";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScopeDenied } from "../../state/session";
import { assistantUsedByHand } from "../generalMode/assistantByHand";
import { failureCopy } from "../knownCopy";
import type { FeatureGuideContent } from "./featureGuideContent";
import { FwaiBotStage } from "./FwaiBotStage";

const QUIET = { reportFailure: false } as const;

const PORTS: TurnOnFwaiBotPorts = {
  signedIn: () => getFwaiAccountSession()?.getState().status === "signedIn",
  computers: () =>
    [...appAtomRegistry.get(environmentPresentations.presentationsAtom)]
      .filter(([, { entry }]) => !isSharedEnvironmentEntry(entry))
      .map(([environmentId, { connection }]) => ({
        environmentId,
        connected: connection.phase === "connected",
        denied: readEnvironmentScopeDenied(environmentId, AuthAccessWriteScope),
      })),
  here: readPrimaryEnvironmentId,
  providers: (environmentId) => readEnvironmentProviders(environmentId) ?? [],
  refresh: () => runAtomCommand(appAtomRegistry, personalAgent.refresh, undefined, QUIET),
  isOn: () => appAtomRegistry.get(personalAgent.stateValueAtom).agent !== null,
  getState: (environmentId) =>
    runAtomCommand(
      appAtomRegistry,
      serverEnvironment.getPersonalAgent,
      { environmentId, input: {} },
      QUIET,
    ),
  enable: (environmentId, modelSelection) => {
    assistantUsedByHand();
    return runAtomCommand(
      appAtomRegistry,
      serverEnvironment.setPersonalAgentEnabled,
      { environmentId, input: { enabled: true, modelSelection } },
      QUIET,
    );
  },
};

const SET_UP_AT = {
  signedOut: "/settings/agent",
  noComputer: "/settings/connections",
  severalComputers: "/settings/agent",
  offline: "/settings/connections",
  notAllowed: "/settings/agent",
  notLinked: "/settings/connections",
  noProvider: "/settings/providers",
} as const satisfies Record<FwaiBotObstacle, string>;

/** Loaded each time before the invite shows, for the provider it would use then. */
export const loadFwaiBotInviteContent = async (
  ports: TurnOnFwaiBotPorts = PORTS,
): Promise<FeatureGuideContent> => ({
  note: await fwaiBotInviteNote(ports),
  Stage: (props) => <FwaiBotStage {...props} scene={FWAI_BOT_INVITE_SCENE} />,
  attempt: async (router, isOpen) => {
    const outcome = await turnOnFwaiBot(ports).catch((error: unknown) => ({
      _tag: "Failed" as const,
      error,
    }));
    if (outcome._tag === "On") return { _tag: "Done" };
    const m = await getMessages();
    if (outcome._tag === "Failed") {
      const error = failureCopy(outcome.error, m, m(FWAI_BOT_TURN_ON_FAILED));
      if (!isOpen()) toastManager.add({ type: "error", title: error });
      return { _tag: "Failed", error };
    }
    toastManager.add({ type: "info", title: m(FWAI_BOT_SET_UP_FIRST[outcome.obstacle]) });
    // Closed meanwhile, the user is doing something else: they are told, not taken away.
    if (isOpen()) void router.navigate({ to: SET_UP_AT[outcome.obstacle] });
    return { _tag: "Left" };
  },
});
