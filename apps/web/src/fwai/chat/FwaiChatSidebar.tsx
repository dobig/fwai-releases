import { useAtomValue } from "@effect/atom-react";
import { useLocation } from "@tanstack/react-router";
import type { ReactNode } from "react";

import { isElectron } from "~/env";
import { chat } from "~/state/chat";
import { SidebarChromeFooter, SidebarChromeHeader } from "../../components/sidebar/SidebarChrome";
import { SidebarContent, SidebarGroup } from "../../components/ui/sidebar";
import { SidebarPersonalAgentRow } from "../../components/personalAgent/SidebarPersonalAgentRow";
import { isChatPath } from "./chatRoutes";
import { FwaiChatSidebarActions } from "./FwaiChatSidebarActions";
import { FwaiChatSidebarResults, FwaiChatSidebarSearch } from "./FwaiChatSearch";
import { FwaiChatSidebarList } from "./FwaiChatSidebarList";
import { FwaiChatSidebarToggle } from "./FwaiChatSidebarToggle";

/** The sidebar on the Messages side: the app's chrome around the conversation list. */
function FwaiChatSidebar() {
  return (
    <>
      <SidebarChromeHeader isElectron={isElectron} />
      <SidebarContent
        className="min-h-full"
        fixedHeader={
          <SidebarGroup className="z-[1]">
            {/* As the thread sidebar: no thread is routed on a chat page. */}
            <SidebarPersonalAgentRow routeThreadKey={null} />
            <FwaiChatSidebarSearch actions={<FwaiChatSidebarActions />} />
            <FwaiChatSidebarToggle />
          </SidebarGroup>
        }
      >
        <FwaiChatSidebarResults fallback={<FwaiChatSidebarList />} />
      </SidebarContent>
      <SidebarChromeFooter isElectron={isElectron} />
    </>
  );
}

/**
 * fwai: while messages are on and a chat page shows, the chat sidebar takes the thread sidebar's
 * place, which unmounts with its row work and thread shortcuts; otherwise `threads` renders.
 */
export function FwaiChatSidebarSwitch(props: { readonly threads: ReactNode }) {
  const enabled = useAtomValue(chat.enabledAtom);
  const pathname = useLocation({ select: (location) => location.pathname });
  return enabled && isChatPath(pathname) ? <FwaiChatSidebar /> : props.threads;
}
