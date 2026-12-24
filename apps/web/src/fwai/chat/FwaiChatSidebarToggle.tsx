import { useAtomValue } from "@effect/atom-react";
import { agentTabToggleSides } from "@t3tools/client-runtime/fwai/agent-tab/agentTab";
import { CHAT_COPY } from "@t3tools/client-runtime/state/chat";
import { useNavigate, useRouter } from "@tanstack/react-router";
import { useMessages } from "gt-react";

import { chat } from "~/state/chat";
import { openPersonalAgent } from "../../components/personalAgent/openPersonalAgent";
import { Toggle, ToggleGroup } from "../../components/ui/toggle-group";
import { AGENT_TAB_COPY } from "../agentTab/agentTabCopy";
import { agentTab, useAgentTabAccount } from "../agentTab/agentTabState";
import { useSidebarSide } from "../agentTab/useSidebarSide";
import { CHAT_HOME_PATH } from "./chatRoutes";
import { UnreadBadge } from "./FwaiChatSidebarList";

/**
 * "Agent / Threads / Messages" under the sidebar search, in the same place on every side: Agent
 * for a signed-in account, Messages while messages are on. The Messages side's buttons
 * sit in its search row.
 */
export function FwaiChatSidebarToggle() {
  const m = useMessages();
  const enabled = useAtomValue(chat.enabledAtom);
  const unread = useAtomValue(chat.unreadCountAtom);
  const signedIn = useAgentTabAccount() === "signedIn";
  const side = useSidebarSide();
  const navigate = useNavigate();
  const router = useRouter();
  const sides = agentTabToggleSides({ signedIn, messagesEnabled: enabled });
  if (sides.length === 0) return null;
  const labelClass = sides.length > 2 ? THREE_TAB_LABEL_CLASS : TOGGLE_LABEL_CLASS;
  return (
    <div data-fwai-chat-side={side} className="pt-1 pb-1">
      <div className="@container/fwai-toggle">
        <ToggleGroup
          aria-label={m(CHAT_COPY.messagesTab)}
          className={sides.length > 2 ? "w-full *:flex-auto" : "w-full *:flex-1"}
          {...(sides.length > 2 ? { size: "xs" as const } : {})}
          value={[side]}
          onValueChange={(next) => {
            const value = next[0];
            if (value === undefined || value === side) return;
            if (value === "agent") void openPersonalAgent(router);
            else void navigate({ to: value === "messages" ? CHAT_HOME_PATH : "/" });
          }}
        >
          {sides.includes("agent") ? (
            <Toggle value="agent">
              <span className={labelClass}>{m(AGENT_TAB_COPY.tab)}</span>
              <AgentBadge />
            </Toggle>
          ) : null}
          <Toggle value="threads">
            <span className={labelClass}>{m(CHAT_COPY.threadsTab)}</span>
          </Toggle>
          {sides.includes("messages") ? (
            <Toggle value="messages">
              <span className={labelClass}>{m(CHAT_COPY.messagesTab)}</span>
              <UnreadBadge count={unread} className={TOGGLE_BADGE_CLASS} />
            </Toggle>
          ) : null}
        </ToggleGroup>
      </div>
    </div>
  );
}

// Three tabs with counts share a narrow sidebar: small labels, and below the width they need,
// counts shrink to a dot in the tab's corner.
const TOGGLE_LABEL_CLASS = "truncate";
const THREE_TAB_LABEL_CLASS = "truncate text-xs";
const TOGGLE_BADGE_CLASS =
  "@max-[14rem]/fwai-toggle:absolute @max-[14rem]/fwai-toggle:top-0.5 @max-[14rem]/fwai-toggle:right-0.5 @max-[14rem]/fwai-toggle:size-1.5 @max-[14rem]/fwai-toggle:min-w-0 @max-[14rem]/fwai-toggle:p-0 @max-[14rem]/fwai-toggle:overflow-hidden @max-[14rem]/fwai-toggle:text-transparent";

function AgentBadge() {
  return (
    <UnreadBadge count={useAtomValue(agentTab.badgeCountAtom)} className={TOGGLE_BADGE_CLASS} />
  );
}
