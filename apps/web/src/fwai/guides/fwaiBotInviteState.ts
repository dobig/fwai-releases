// fwai: whether this client may invite the account to turn fwai Bot on, as it stands now.
import { useAtomValue } from "@effect/atom-react";
import { isFwaiBotInvitable } from "@t3tools/client-runtime/fwai/guides/fwaiBotInvite";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";

import { getFwaiAccountSession } from "../../fwaiAccount/session";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { fwaiBotComputers, hasOnlyUnaddedComputers } from "../../state/fwaiBotComputers";
import { personalAgent, personalAgentWindowAtom } from "../../state/personalAgent";
import {
  type AutomaticAssistantProgress,
  readAutomaticAssistant,
  useAutomaticAssistant,
} from "../generalMode/automaticAssistantProgress";
import { hasNoLocalEnvironment } from "../generalMode/useModeChosen";

/** Whether nothing is to be offered: the Bot may still turn on without the user, or was on before. */
export const mayStillTurnOn = (progress: AutomaticAssistantProgress, elsewhere: boolean): boolean =>
  elsewhere || progress === "waiting" || progress === "wasOn";

export function useFwaiBotInvitable(accountId: string | null): boolean {
  const state = useAtomValue(personalAgent.stateValueAtom);
  const hadConversation = useAtomValue(personalAgentWindowAtom) !== null;
  const turningOnByItself = mayStillTurnOn(
    useAutomaticAssistant(accountId ?? ""),
    useAtomValue(fwaiBotComputers.mayTurnOnElsewhereAtom),
  );
  return accountId !== null && isFwaiBotInvitable({ state, hadConversation, turningOnByItself });
}

/** Reads the relay again first: another device may just have turned it on. */
export async function confirmFwaiBotInvitable(): Promise<boolean> {
  await runAtomCommand(appAtomRegistry, personalAgent.refresh, undefined, { reportFailure: false });
  const account = getFwaiAccountSession()?.getState();
  if (account?.status !== "signedIn") return false;
  if (hasNoLocalEnvironment() && (await hasOnlyUnaddedComputers())) return false;
  return isFwaiBotInvitable({
    state: appAtomRegistry.get(personalAgent.stateValueAtom),
    hadConversation: appAtomRegistry.get(personalAgentWindowAtom) !== null,
    turningOnByItself: mayStillTurnOn(
      readAutomaticAssistant(account.user.id),
      appAtomRegistry.get(fwaiBotComputers.mayTurnOnElsewhereAtom),
    ),
  });
}
