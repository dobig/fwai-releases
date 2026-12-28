// fwai: whether this phone may invite the account to turn fwai Bot on, as it stands now. Turning on
// by itself is each computer's own work; the phone leaves it to any that may still do it.
import { useAtomValue } from "@effect/atom-react";
import { isFwaiBotInvitable } from "@t3tools/client-runtime/fwai/guides/fwaiBotInvite";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";

import { fwaiAccountSession } from "../../features/cloud/fwaiAccount";
import { appAtomRegistry } from "../../state/atom-registry";
import { fwaiBotComputers, hasOnlyUnaddedComputers } from "../../state/fwaiBotComputers";
import { personalAgent, personalAgentWindowAtom } from "../../state/personalAgent";

export function useFwaiBotInvitable(accountId: string | null): boolean {
  const state = useAtomValue(personalAgent.stateValueAtom);
  const hadConversation = useAtomValue(personalAgentWindowAtom) !== null;
  const turningOnByItself = useAtomValue(fwaiBotComputers.mayTurnOnElsewhereAtom);
  return accountId !== null && isFwaiBotInvitable({ state, hadConversation, turningOnByItself });
}

/** Reads the relay again first: a computer may just have turned it on. */
export async function confirmFwaiBotInvitable(): Promise<boolean> {
  await runAtomCommand(appAtomRegistry, personalAgent.refresh, undefined, { reportFailure: false });
  return (
    fwaiAccountSession?.getState().status === "signedIn" &&
    !(await hasOnlyUnaddedComputers()) &&
    isFwaiBotInvitable({
      state: appAtomRegistry.get(personalAgent.stateValueAtom),
      hadConversation: appAtomRegistry.get(personalAgentWindowAtom) !== null,
      turningOnByItself: appAtomRegistry.get(fwaiBotComputers.mayTurnOnElsewhereAtom),
    })
  );
}
