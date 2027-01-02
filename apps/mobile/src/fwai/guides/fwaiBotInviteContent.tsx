// fwai: the invite to turn fwai Bot on, on the phone: its picture and what its button does.
import { isSharedEnvironmentEntry } from "@t3tools/client-runtime/connection";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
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
import { getMessages } from "gt-react-native";

import * as Dialog from "../../components/ui/Dialog";
import { fwaiAccountSession } from "../../features/cloud/fwaiAccount";
import { openSettings } from "../../features/settings/settings-navigation";
import { appAtomRegistry } from "../../state/atom-registry";
import { personalAgent } from "../../state/personalAgent";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScopeDenied } from "../../state/session";
import type { FeatureGuideContent } from "./featureGuideContent";
import { FwaiBotStage } from "./FwaiBotStage";

const QUIET = { reportFailure: false } as const;

const PORTS: TurnOnFwaiBotPorts = {
  signedIn: () => fwaiAccountSession?.getState().status === "signedIn",
  computers: () =>
    [...appAtomRegistry.get(environmentPresentations.presentationsAtom)]
      .filter(([, { entry }]) => !isSharedEnvironmentEntry(entry))
      .map(([environmentId, { connection }]) => ({
        environmentId,
        connected: connection.phase === "connected",
        denied: readEnvironmentScopeDenied(environmentId, AuthAccessWriteScope),
      })),
  here: () => null,
  providers: (environmentId) =>
    appAtomRegistry.get(environmentPresentations.providersByEnvironmentAtom).get(environmentId) ??
    [],
  refresh: () => runAtomCommand(appAtomRegistry, personalAgent.refresh, undefined, QUIET),
  isOn: () => appAtomRegistry.get(personalAgent.stateValueAtom).agent !== null,
  getState: (environmentId) =>
    runAtomCommand(
      appAtomRegistry,
      serverEnvironment.getPersonalAgent,
      { environmentId, input: {} },
      QUIET,
    ),
  enable: (environmentId, modelSelection) =>
    runAtomCommand(
      appAtomRegistry,
      serverEnvironment.setPersonalAgentEnabled,
      { environmentId, input: { enabled: true, modelSelection } },
      QUIET,
    ),
};

const SET_UP_AT = {
  signedOut: "SettingsAgent",
  noComputer: "SettingsEnvironments",
  severalComputers: "SettingsAgent",
  offline: "SettingsEnvironments",
  notAllowed: "SettingsAgent",
  // A computer links itself; here its settings only say so.
  notLinked: "SettingsAgent",
  noProvider: "SettingsProviderAccounts",
} as const satisfies Record<FwaiBotObstacle, string>;

/** Loaded each time before the invite shows, for the provider it would use then. */
export const loadFwaiBotInviteContent = async (): Promise<FeatureGuideContent> => ({
  note: await fwaiBotInviteNote(PORTS),
  Stage: (props) => <FwaiBotStage {...props} scene={FWAI_BOT_INVITE_SCENE} />,
  attempt: async (navigation, isOpen) => {
    const outcome = await turnOnFwaiBot(PORTS).catch((error: unknown) => ({
      _tag: "Failed" as const,
      error,
    }));
    if (outcome._tag === "On") return { _tag: "Done" };
    const m = await getMessages();
    if (outcome._tag === "Failed") {
      const error = errorDisplayMessage(outcome.error, m) ?? m(FWAI_BOT_TURN_ON_FAILED);
      if (!isOpen()) Dialog.alert(error);
      return { _tag: "Failed", error };
    }
    // Closed meanwhile, the user is doing something else: they are told, not taken away.
    if (isOpen()) openSettings(navigation, SET_UP_AT[outcome.obstacle]);
    Dialog.alert(m(FWAI_BOT_SET_UP_FIRST[outcome.obstacle]));
    return { _tag: "Left" };
  },
});
