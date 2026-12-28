import { useAtomValue } from "@effect/atom-react";
import { CHAT_COPY } from "@t3tools/client-runtime/state/chat";
import { useLocation, useNavigate, useRouter } from "@tanstack/react-router";
import { useMessages } from "gt-react";

import { chat } from "~/state/chat";
import { personalAgentReachableAtom } from "~/state/personalAgent";
import { openPersonalAgent } from "../../components/personalAgent/openPersonalAgent";
import { Toggle, ToggleGroup } from "../../components/ui/toggle-group";
import { CHAT_HOME_PATH, isChatPath } from "./chatRoutes";
import { UnreadBadge } from "./FwaiChatSidebarList";

/**
 * "Threads / Messages" under the sidebar search, only while messages are on, in the same place on
 * both sides; the Messages side's buttons sit in its search row.
 */
export function FwaiChatSidebarToggle() {
  const m = useMessages();
  const enabled = useAtomValue(chat.enabledAtom);
  const unread = useAtomValue(chat.unreadCountAtom);
  const pathname = useLocation({ select: (location) => location.pathname });
  const navigate = useNavigate();
  const router = useRouter();
  const agentOn = useAtomValue(personalAgentReachableAtom);
  if (!enabled) return null;
  const side = isChatPath(pathname) ? "messages" : "threads";
  return (
    <div data-fwai-chat-side={side} className="pt-1 pb-1">
      <div className="px-2">
        <ToggleGroup
          aria-label={m(CHAT_COPY.messagesTab)}
          className="w-full *:flex-1"
          value={[side]}
          onValueChange={(next) => {
            const value = next[0];
            if (value === undefined || value === side) return;
            // Threads opens on the agent's conversation while the agent is on.
            if (value === "threads" && agentOn) void openPersonalAgent(router);
            else void navigate({ to: value === "messages" ? CHAT_HOME_PATH : "/" });
          }}
        >
          <Toggle value="threads">{m(CHAT_COPY.threadsTab)}</Toggle>
          <Toggle value="messages">
            {m(CHAT_COPY.messagesTab)}
            <UnreadBadge count={unread} />
          </Toggle>
        </ToggleGroup>
      </div>
    </div>
  );
}
