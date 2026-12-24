// fwai: which sidebar tab is selected, from the page that is open (dobig/fwai_code#757). The
// agent's window and every task under it are the Agent tab however they were opened: the toggle,
// a link, a notification or the command palette. Settings and Usage keep the side they opened over.
import { useAtomValue } from "@effect/atom-react";
import type { AgentTabSide } from "@t3tools/client-runtime/fwai/agent-tab/agentTab";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { useLocation, useParams } from "@tanstack/react-router";
import { useState } from "react";

import { isAppModalPage } from "../../components/sidebar/mainAppLocation";
import { chat } from "../../state/chat";
import { resolveThreadRouteRef } from "../../threadRoutes";
import { isChatPath } from "../chat/chatRoutes";
import { AGENT_PATH } from "./agentHome";
import { agentTab, useAgentTabAccount } from "./agentTabState";

export function useSidebarSide(): AgentTabSide {
  const signedIn = useAgentTabAccount() === "signedIn";
  const messagesEnabled = useAtomValue(chat.enabledAtom);
  const pathname = useLocation({ select: (location) => location.pathname });
  const routeKey = useParams({
    strict: false,
    select: (params) => {
      const ref = resolveThreadRouteRef(params);
      return ref === null ? null : threadKey(ref);
    },
  });
  const agentKeys = useAtomValue(agentTab.threadKeysAtom);
  const live: AgentTabSide =
    signedIn && (pathname === AGENT_PATH || (routeKey !== null && agentKeys.has(routeKey)))
      ? "agent"
      : messagesEnabled && isChatPath(pathname)
        ? "messages"
        : "threads";
  const modalOpen = isAppModalPage(pathname);
  const [background, setBackground] = useState(live);
  if (!modalOpen && background !== live) setBackground(live);
  return modalOpen ? background : live;
}
