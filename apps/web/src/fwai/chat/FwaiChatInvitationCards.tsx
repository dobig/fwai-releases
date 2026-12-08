import { useAtomValue } from "@effect/atom-react";
import {
  CHAT_COPY,
  chatContactRequestCard,
  chatCopy,
  chatPersonName,
} from "@t3tools/client-runtime/state/chat";
import type { ChatInvitation } from "@t3tools/contracts";
import { useMessages } from "gt-react";
import { useState } from "react";

import { chat } from "~/state/chat";
import { Button } from "../../components/ui/button";
import { GroupAvatar } from "./chatPeople";
import { ContactRequestRow } from "./FwaiChatContactRequests";
import { InvitationPreviewDialog, useInvitationActions } from "./FwaiChatGroupDialogs";
import { ChatSidebarRowBody } from "./FwaiChatSidebarRow";

function InvitationRow(props: {
  readonly invitation: ChatInvitation;
  readonly onView: () => void;
}) {
  const m = useMessages();
  const actions = useInvitationActions();
  const [busy, setBusy] = useState(false);
  const { invitation } = props;
  const title = invitation.title ?? m(CHAT_COPY.group);
  const run = async (action: (item: ChatInvitation) => Promise<boolean>) => {
    setBusy(true);
    await action(invitation);
    setBusy(false);
  };
  return (
    <li
      className="list-none py-0.5"
      data-chat-invitation-card={invitation.id}
      aria-label={`${m(CHAT_COPY.groupInvitation)}: ${title}`}
    >
      <div className="flex flex-col gap-1.5 rounded-md px-2.5 py-1.5">
        <div className="flex items-center gap-2.5">
          <ChatSidebarRowBody
            avatar={<GroupAvatar conversationId={invitation.conversationId} title={title} />}
            title={title}
            strong
            line={chatCopy.invitedBy(chatPersonName(invitation.inviterUsername, m), m)}
          />
        </div>
        <div className="ms-10.5 flex items-center gap-1.5">
          <Button size="xs" disabled={busy} onClick={() => void run(actions.join)}>
            {m(CHAT_COPY.join)}
          </Button>
          <Button size="xs" variant="ghost" disabled={busy} onClick={props.onView}>
            {m(CHAT_COPY.view)}
          </Button>
          <Button
            size="xs"
            variant="ghost"
            disabled={busy}
            onClick={() => void run(actions.ignore)}
          >
            {m(CHAT_COPY.ignore)}
          </Button>
        </div>
      </div>
    </li>
  );
}

/**
 * Contact requests and group invitations waiting for the person, above the conversations; a
 * small heading counts them when there is more than one.
 */
export function FwaiChatPendingCards() {
  const m = useMessages();
  const requests = useAtomValue(chat.contactRequestsValueAtom);
  const invitations = useAtomValue(chat.invitationsValueAtom);
  const [viewing, setViewing] = useState<ChatInvitation | null>(null);
  const count = requests.incoming.length + invitations.invitations.length;
  if (count === 0 && viewing === null) return null;
  return (
    <>
      {count > 0 ? (
        <div className="mb-1 border-b border-sidebar-border/60 pb-1">
          {count > 1 ? (
            <h3 className="px-2.5 pt-1 text-xs text-secondary-label">
              {chatCopy.pendingCount(count, m)}
            </h3>
          ) : null}
          {requests.incoming.length > 0 ? (
            <ul className="flex flex-col" data-fwai-chat-contact-requests="">
              {requests.incoming.map((request) => (
                <ContactRequestRow key={request.id} card={chatContactRequestCard(request, m)} />
              ))}
            </ul>
          ) : null}
          {invitations.invitations.length > 0 ? (
            <ul className="flex flex-col" data-fwai-chat-invitations="">
              {invitations.invitations.map((invitation) => (
                <InvitationRow
                  key={invitation.id}
                  invitation={invitation}
                  onView={() => setViewing(invitation)}
                />
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
      {viewing !== null ? (
        <InvitationPreviewDialog
          key={viewing.id}
          invitation={viewing}
          onClose={() => setViewing(null)}
        />
      ) : null}
    </>
  );
}
