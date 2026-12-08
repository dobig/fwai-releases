import { useAtomValue } from "@effect/atom-react";
import {
  CHAT_CONTACT_REQUEST_COPY,
  CHAT_COPY,
  chatContactRequestCard,
  chatPersonName,
} from "@t3tools/client-runtime/state/chat";
import { useMessages } from "gt-react";
import { UserPlusIcon } from "lucide-react";
import type { ReactNode } from "react";
import { useState } from "react";

import { isElectron } from "~/env";
import { chat } from "~/state/chat";
import { useAtomCommand } from "~/state/use-atom-command";
import { useOrganizationState } from "../../components/sharing/colleagues";
import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { Spinner } from "../../components/ui/spinner";
import { WorkspaceBreadcrumb, WorkspaceBreadcrumbItem } from "../../components/WorkspaceBreadcrumb";
import { WorkspacePageHeader } from "../../components/WorkspacePageHeader";
import {
  ChatAvatar,
  ChatListPlaceholder,
  reportChatResult,
  useChatSelfId,
  useColleagueList,
  useOpenDirectMessage,
} from "./chatPeople";
import {
  AddContactDialog,
  chatAddContactRequestedAtom,
  SentContactRequestRow,
} from "./FwaiChatContactRequests";

function Section(props: {
  readonly title: string;
  readonly action?: ReactNode;
  readonly children: ReactNode;
}) {
  return (
    <section className="mt-6 first:mt-2">
      <div className="mb-1.5 flex min-h-7 items-center justify-between px-1 text-xs text-muted-foreground">
        <h2 className="font-medium">{props.title}</h2>
        {props.action}
      </div>
      <ul className="flex flex-col">{props.children}</ul>
    </section>
  );
}

function PersonRow(props: {
  readonly userId: string;
  readonly name: string;
  readonly detail: string;
  readonly badge?: string;
  readonly badgeVariant?: "warning" | "outline";
  readonly action: ReactNode;
}) {
  return (
    <li className="flex items-center gap-3 rounded-lg px-2.5 py-2 hover:bg-accent">
      <ChatAvatar userId={props.userId} name={props.name} size="md" />
      <div className="min-w-0 flex-1">
        <div className="truncate text-sm font-medium">{props.name}</div>
        <div className="truncate text-xs text-muted-foreground">{props.detail}</div>
      </div>
      {props.badge !== undefined ? (
        <Badge variant={props.badgeVariant ?? "warning"} size="sm">
          {props.badge}
        </Badge>
      ) : null}
      {props.action}
    </li>
  );
}

function Hint(props: { readonly children: ReactNode }) {
  return <li className="px-2.5 py-2 text-sm text-muted-foreground">{props.children}</li>;
}

/** `/chat/contacts`: colleagues from the organization, external contacts and blocked people. */
export function FwaiChatContacts() {
  const m = useMessages();
  const selfId = useChatSelfId();
  const organization = useOrganizationState();
  const colleagues = useColleagueList();
  const contacts = useAtomValue(chat.contactsValueAtom);
  const unblock = useAtomCommand(chat.unblock, { reportFailure: false });
  const openDirectMessage = useOpenDirectMessage();
  const requests = useAtomValue(chat.contactRequestsValueAtom);
  // The command palette's "Add contact" bumps this; the dialog opens once per bump.
  const addRequested = useAtomValue(chatAddContactRequestedAtom);
  const [addSeen, setAddSeen] = useState(addRequested);
  const [addOpen, setAddOpen] = useState(false);
  if (addRequested !== addSeen) {
    setAddSeen(addRequested);
    setAddOpen(true);
  }
  const blocked = new Set(contacts.blocks.map((block) => block.userId));
  const messageButton = (userId: string) => (
    <Button size="xs" variant="outline" onClick={() => void openDirectMessage(userId)}>
      {m(CHAT_COPY.message)}
    </Button>
  );
  const organizationName =
    organization.status === "ready" ? organization.response.organization?.name : undefined;
  return (
    <>
      <WorkspacePageHeader electron={isElectron} className="relative bg-background">
        <WorkspaceBreadcrumb ariaLabel={m(CHAT_COPY.contacts)}>
          <WorkspaceBreadcrumbItem current>
            <h1>{m(CHAT_COPY.contacts)}</h1>
          </WorkspaceBreadcrumbItem>
        </WorkspaceBreadcrumb>
      </WorkspacePageHeader>
      <div className="min-h-0 flex-1 overflow-y-auto scrollbar-gutter-both">
        <div className="mx-auto w-full max-w-3xl px-5 pb-10">
          {colleagues.status === "none" ? null : (
            <Section
              title={
                colleagues.status === "ready"
                  ? `${organizationName ?? m(CHAT_COPY.colleagues)} · ${colleagues.members.length - (colleagues.members.some((it) => it.user_id === selfId) ? 1 : 0)}`
                  : (organizationName ?? m(CHAT_COPY.colleagues))
              }
            >
              {colleagues.status === "loading" ? (
                <Hint>
                  <Spinner className="size-4" />
                </Hint>
              ) : colleagues.status === "failed" ? (
                <Hint>{m(CHAT_COPY.colleaguesFailed)}</Hint>
              ) : (
                colleagues.members
                  .filter((member) => member.user_id !== selfId)
                  .map((member) => (
                    <PersonRow
                      key={member.user_id}
                      userId={member.user_id}
                      name={member.username}
                      detail={m(CHAT_COPY.colleague)}
                      action={messageButton(member.user_id)}
                      {...(blocked.has(member.user_id)
                        ? { badge: m(CHAT_COPY.blocked), badgeVariant: "outline" as const }
                        : {})}
                    />
                  ))
              )}
            </Section>
          )}
          <Section
            title={`${m(CHAT_COPY.externalContacts)} · ${contacts.contacts.length}`}
            action={
              <Button size="xs" variant="outline" onClick={() => setAddOpen(true)}>
                <UserPlusIcon />
                {m(CHAT_CONTACT_REQUEST_COPY.addContact)}
              </Button>
            }
          >
            {contacts.contacts.length === 0 ? (
              <li>
                <ChatListPlaceholder
                  loaded={contacts.loaded}
                  failed={contacts.error._tag === "Some"}
                  failedText={m(CHAT_COPY.contactsFailed)}
                  emptyText={m(CHAT_COPY.noExternalContacts)}
                  className="justify-start px-2.5 py-2 text-left text-sm text-muted-foreground"
                />
              </li>
            ) : (
              contacts.contacts.map((contact) => (
                <PersonRow
                  key={contact.userId}
                  userId={contact.userId}
                  name={chatPersonName(contact.username, m)}
                  detail={m(CHAT_COPY.externalContact)}
                  badge={blocked.has(contact.userId) ? m(CHAT_COPY.blocked) : m(CHAT_COPY.external)}
                  badgeVariant={blocked.has(contact.userId) ? "outline" : "warning"}
                  action={messageButton(contact.userId)}
                />
              ))
            )}
          </Section>
          {requests.outgoing.length > 0 ? (
            <Section
              title={`${m(CHAT_CONTACT_REQUEST_COPY.sentRequests)} · ${requests.outgoing.length}`}
            >
              {requests.outgoing.map((request) => (
                <SentContactRequestRow key={request.id} card={chatContactRequestCard(request, m)} />
              ))}
            </Section>
          ) : null}
          {contacts.blocks.length > 0 ? (
            <Section title={`${m(CHAT_COPY.blocked)} · ${contacts.blocks.length}`}>
              {contacts.blocks.map((block) => (
                <PersonRow
                  key={block.userId}
                  userId={block.userId}
                  name={chatPersonName(block.username, m)}
                  detail={m(CHAT_COPY.blocked)}
                  action={
                    <Button
                      size="xs"
                      variant="outline"
                      onClick={() => void unblock(block.userId).then(reportChatResult)}
                    >
                      {m(CHAT_COPY.unblock)}
                    </Button>
                  }
                />
              ))}
            </Section>
          ) : null}
        </div>
      </div>
      {addOpen ? <AddContactDialog onClose={() => setAddOpen(false)} /> : null}
    </>
  );
}
