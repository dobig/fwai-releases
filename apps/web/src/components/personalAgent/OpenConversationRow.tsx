import { useAtomValue } from "@effect/atom-react";
import { useRouter } from "@tanstack/react-router";
import { T } from "gt-react";

import { personalAgent, personalAgentWindowAtom } from "~/state/personalAgent";
import { SettingsRow } from "../settings/settingsLayout";
import { Button } from "../ui/button";
import { openPersonalAgent } from "./openPersonalAgent";

/** The way back to a turned-off agent's conversation, where its tasks may still ask something. */
export function OpenConversationRow() {
  const router = useRouter();
  const { agent } = useAtomValue(personalAgent.stateValueAtom);
  const window = useAtomValue(personalAgentWindowAtom);
  if (agent !== null || window === null) return null;
  return (
    <SettingsRow
      title={<T>Earlier conversation</T>}
      description={<T>Tasks it started may still be running and ask you there.</T>}
      control={
        <Button size="sm" variant="outline" onClick={() => void openPersonalAgent(router)}>
          <T>Open conversation</T>
        </Button>
      }
    />
  );
}
