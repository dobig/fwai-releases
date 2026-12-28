import { useAtomValue } from "@effect/atom-react";
import { agentFigureMood } from "@t3tools/client-runtime/fwai/agent-figure";
import { useGT } from "gt-react";
import { useRef } from "react";

import { Button } from "../../components/ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../components/ui/tooltip";
import { cn } from "../../lib/utils";
import { agentUnread, agentWorkingAtom, personalAgent } from "../../state/personalAgent";
import { useAgentFigureGuided } from "./agentFigureGuided";
import { AgentGlyph } from "./AgentGlyph";
import { AgentHeaderDot } from "./AgentUnreadIcon";
import { useAgentArrivalsSeen, useAgentHeaderButtonName } from "./agentUnreadSign";
import {
  arriveAgentFigure,
  useAgentFigureHere,
  useAgentFigureLeaves,
  useAgentFigurePlace,
} from "./agentFigurePlace";

/** The figure in the chat header, among its buttons; pressing it puts it over the app. */
export function AgentFigureHeaderButton() {
  const gt = useGT();
  const { agent } = useAtomValue(personalAgent.stateValueAtom);
  const { inConversation, move, place } = useAgentFigureHere();
  const hidden = place === "bar";
  const floatsElsewhere = useAgentFigurePlace() === "float";
  const rootRef = useRef<HTMLSpanElement>(null);
  const working = useAtomValue(agentWorkingAtom);
  const guided = useAgentFigureGuided() !== null;
  const name = useAgentHeaderButtonName();
  const { unread, waiting } = useAtomValue(agentUnread.unreadAtom);
  useAgentArrivalsSeen(hidden || guided);
  useAgentFigureLeaves(rootRef, agent !== null && hidden && inConversation && floatsElsewhere);
  if (agent === null || !hidden) return null;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            ref={(element) => {
              rootRef.current = element;
              arriveAgentFigure(element);
            }}
            className={cn("relative mr-1 flex shrink-0", guided && "invisible")}
          />
        }
      >
        <Button
          size="icon-sm"
          variant="ghost"
          className="[-webkit-app-region:no-drag]"
          aria-label={name}
          onClick={(event) => move("float", event.currentTarget)}
        >
          <span data-fwai-agent-header-icon="">
            {/* The toggles beside it are 18 units wide and 1.75 thick at 16 px; its head is 16 wide. */}
            <AgentGlyph
              mood={agentFigureMood({ working, rested: false })}
              strokeWidth={1.55}
              className="size-4.5 text-foreground! opacity-80"
            />
          </span>
        </Button>
        {unread || waiting > 0 ? <AgentHeaderDot /> : null}
      </TooltipTrigger>
      <TooltipPopup side="bottom">{gt`Show the agent on screen`}</TooltipPopup>
    </Tooltip>
  );
}
