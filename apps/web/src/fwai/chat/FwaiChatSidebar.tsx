import type { ReactNode } from "react";

import { isElectron } from "~/env";
import { SidebarChromeFooter, SidebarChromeHeader } from "../../components/sidebar/SidebarChrome";
import { SidebarContent, SidebarGroup } from "../../components/ui/sidebar";
import { FwaiAgentSidebar } from "../agentTab/FwaiAgentSidebar";
import { useSidebarSide } from "../agentTab/useSidebarSide";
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
 * fwai: on the Agent side or a chat page while messages are on, that side's sidebar takes
 * the thread sidebar's place, which unmounts with its row work and thread shortcuts; otherwise
 * `threads` renders.
 */
export function FwaiChatSidebarSwitch(props: { readonly threads: ReactNode }) {
  const side = useSidebarSide();
  if (side === "agent") return <FwaiAgentSidebar />;
  return side === "messages" ? <FwaiChatSidebar /> : props.threads;
}
