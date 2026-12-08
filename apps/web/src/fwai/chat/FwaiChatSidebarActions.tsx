import { CHAT_CONTACT_REQUEST_COPY, CHAT_COPY } from "@t3tools/client-runtime/state/chat";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { useMessages } from "gt-react";
import { SquarePenIcon, UserPlusIcon, UsersIcon } from "lucide-react";
import { useState } from "react";

import { SidebarHeaderIconButton } from "../../components/sidebar/SidebarThreadHeader";
import { CHAT_CONTACTS_PATH } from "./chatRoutes";
import { useCloseMobileSidebar } from "./chatPeople";
import { AddContactDialog } from "./FwaiChatContactRequests";
import { NewMessageDialog } from "./FwaiChatDialogs";

/** The Messages side's header buttons, where the threads side has project scope and New thread. */
export function FwaiChatSidebarActions() {
  const m = useMessages();
  const pathname = useLocation({ select: (location) => location.pathname });
  const navigate = useNavigate();
  const closeMobileSidebar = useCloseMobileSidebar();
  const [open, setOpen] = useState<"add" | "new" | null>(null);
  return (
    <>
      <SidebarHeaderIconButton
        label={m(CHAT_COPY.contacts)}
        aria-pressed={pathname === CHAT_CONTACTS_PATH}
        onClick={() => {
          closeMobileSidebar();
          void navigate({ to: CHAT_CONTACTS_PATH });
        }}
      >
        <UsersIcon />
      </SidebarHeaderIconButton>
      <SidebarHeaderIconButton
        label={m(CHAT_CONTACT_REQUEST_COPY.addContact)}
        onClick={() => setOpen("add")}
      >
        <UserPlusIcon />
      </SidebarHeaderIconButton>
      <SidebarHeaderIconButton label={m(CHAT_COPY.newMessage)} onClick={() => setOpen("new")}>
        <SquarePenIcon />
      </SidebarHeaderIconButton>
      {open === "add" ? <AddContactDialog onClose={() => setOpen(null)} /> : null}
      {open === "new" ? <NewMessageDialog onClose={() => setOpen(null)} /> : null}
    </>
  );
}
