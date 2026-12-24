// fwai: the Agent tab's own page, `/agent` (dobig/fwai_code#757): the agent's window once the
// relay names it, else how to turn it on. While it is being read the page waits, for at most
// AGENT_READ_TIMEOUT_MS, so an unreachable relay still ends on the turn-on page.
import { useAtomValue } from "@effect/atom-react";
import { deadlineAfter } from "@t3tools/client-runtime/clock";
import { Navigate, useNavigate } from "@tanstack/react-router";
import { useMessages } from "gt-react";
import { BotMessageSquareIcon } from "lucide-react";
import { type ReactNode, useState } from "react";

import { isElectron } from "~/env";
import { workspaceAreaProps } from "~/lib/workspaceFocus";
import { buildThreadRouteParams } from "~/threadRoutes";
import { Button } from "../../components/ui/button";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "../../components/ui/empty";
import { SidebarInset } from "../../components/ui/sidebar";
import { WorkspacePageHeader } from "../../components/WorkspacePageHeader";
import { useDeadlinePassed } from "../../hooks/useDeadline";
import { AGENT_TAB_COPY } from "./agentTabCopy";
import { agentStateAtom, useAgentTabAccount } from "./agentTabState";
import { usePersonalAgentToggle } from "./usePersonalAgentToggle";

/** How long a launch or `/agent` waits for the relay to say whether the agent is on. */
export const AGENT_READ_TIMEOUT_MS = 5_000;

export function FwaiAgentRoute() {
  const account = useAgentTabAccount();
  const state = useAtomValue(agentStateAtom);
  const [deadline] = useState(() => deadlineAfter(AGENT_READ_TIMEOUT_MS));
  const reading =
    account === "loading" || (account === "signedIn" && !state.loaded && !state.failed);
  const timedOut = useDeadlinePassed(reading ? deadline : null);
  if (account === "signedOut") return <Navigate to="/" replace />;
  if (state.agent !== null) {
    return (
      <Navigate
        to="/$environmentId/$threadId"
        params={buildThreadRouteParams({
          environmentId: state.agent.environmentId,
          threadId: state.agent.threadId,
        })}
        replace
      />
    );
  }
  return <AgentPage>{reading && !timedOut ? null : <AgentOff />}</AgentPage>;
}

function AgentPage(props: { readonly children: ReactNode }) {
  const m = useMessages();
  return (
    <SidebarInset
      {...workspaceAreaProps("home", 1, m(AGENT_TAB_COPY.tab))}
      role="main"
      className="relative h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      {isElectron ? <WorkspacePageHeader electron /> : null}
      <Empty className="flex-1">{props.children}</Empty>
    </SidebarInset>
  );
}

/** The existing turn-on flow: on where it was set up, else Settings → Agent. */
function AgentOff() {
  const m = useMessages();
  const navigate = useNavigate();
  const toggle = usePersonalAgentToggle();
  return (
    <EmptyHeader className="max-w-md">
      <EmptyMedia variant="icon">
        <BotMessageSquareIcon />
      </EmptyMedia>
      <EmptyTitle>{m(AGENT_TAB_COPY.offTitle)}</EmptyTitle>
      <EmptyDescription>{m(AGENT_TAB_COPY.offDescription)}</EmptyDescription>
      <div className="mt-5 flex justify-center gap-2">
        <Button size="sm" disabled={toggle.busy} onClick={() => void toggle.set(true)}>
          {m(AGENT_TAB_COPY.turnOn)}
        </Button>
        <Button
          size="sm"
          variant="outline"
          onClick={() => void navigate({ to: "/settings/agent" })}
        >
          {m(AGENT_TAB_COPY.settings)}
        </Button>
      </div>
    </EmptyHeader>
  );
}
