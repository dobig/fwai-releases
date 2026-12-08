import { CHAT_COPY, chatPersonName } from "@t3tools/client-runtime/state/chat";
import { useMessages } from "gt-react";
import { useAtomSet, useAtomValue } from "@effect/atom-react";
import { UserPlusIcon, UsersIcon } from "lucide-react";
import { useState, type ReactNode } from "react";

import { cn } from "~/lib/utils";
import { chat } from "~/state/chat";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../../components/ui/alert-dialog";
import { Button } from "../../components/ui/button";
import {
  Command,
  CommandDialog,
  CommandDialogPopup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandPanel,
} from "../../components/ui/command";
import {
  ChatAvatar,
  ExternalBadge,
  useChatSelfId,
  useCloseMobileSidebar,
  useColleagueList,
  useOpenDirectMessage,
} from "./chatPeople";
import { chatInviteAfterCreateAtom } from "./chatGroupState";
import { AddContactDialog } from "./FwaiChatContactRequests";
import { NewGroupDialog } from "./FwaiChatGroupDialogs";

type NewMessageItem =
  | { readonly kind: "group" }
  | {
      readonly kind: "person";
      readonly userId: string;
      readonly name: string;
      readonly external: boolean;
    }
  | { readonly kind: "add" };

const itemValue = (item: NewMessageItem) =>
  item.kind === "person" ? `person:${item.userId}` : item.kind;

/** Colleagues, then contacts, by name; never the reader or someone they blocked. */
function usePeopleToMessage() {
  const m = useMessages();
  const selfId = useChatSelfId();
  const colleagues = useColleagueList();
  const contacts = useAtomValue(chat.contactsValueAtom);
  const blocked = new Set(contacts.blocks.map((block) => block.userId));
  const seen = new Set<string>(selfId === null ? [] : [selfId]);
  const people: Array<Extract<NewMessageItem, { kind: "person" }>> = [];
  for (const member of colleagues.status === "ready" ? colleagues.members : []) {
    if (seen.has(member.user_id) || blocked.has(member.user_id)) continue;
    seen.add(member.user_id);
    people.push({ kind: "person", userId: member.user_id, name: member.username, external: false });
  }
  for (const contact of contacts.contacts) {
    if (seen.has(contact.userId) || blocked.has(contact.userId)) continue;
    seen.add(contact.userId);
    people.push({
      kind: "person",
      userId: contact.userId,
      name: chatPersonName(contact.username, m),
      external: true,
    });
  }
  return people.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * The sidebar's pen on the Messages side: search colleagues and contacts to message one, start a
 * group, or add a contact by username or email, taking the search along.
 */
export function NewMessageDialog(props: { readonly onClose: () => void }) {
  const m = useMessages();
  const closeMobileSidebar = useCloseMobileSidebar();
  const inviteAfterCreate = useAtomSet(chatInviteAfterCreateAtom);
  const openDirectMessage = useOpenDirectMessage();
  const people = usePeopleToMessage();
  const [step, setStep] = useState<"choose" | "group" | "add">("choose");
  const [query, setQuery] = useState("");
  if (step === "add")
    return <AddContactDialog initialQuery={query.trim()} onClose={props.onClose} />;
  if (step === "group") {
    return <NewGroupDialog onClose={props.onClose} onCreated={inviteAfterCreate} />;
  }
  const needle = query.trim().toLowerCase();
  const matches = (text: string) => needle === "" || text.toLowerCase().includes(needle);
  const items: ReadonlyArray<NewMessageItem> = [
    ...(matches(m(CHAT_COPY.newGroup)) ? [{ kind: "group" as const }] : []),
    ...people.filter((person) => matches(person.name)),
    { kind: "add" as const },
  ];
  const pick = (item: NewMessageItem) => {
    if (item.kind === "group") return setStep("group");
    if (item.kind === "add") return setStep("add");
    props.onClose();
    closeMobileSidebar();
    void openDirectMessage(item.userId);
  };
  return (
    <CommandDialog open onOpenChange={(open) => (open ? undefined : props.onClose())}>
      <CommandDialogPopup aria-label={m(CHAT_COPY.newMessage)} className="max-w-md">
        <Command
          mode="none"
          items={items.map(itemValue)}
          value={query}
          onValueChange={(next) => setQuery(next)}
        >
          <CommandInput placeholder={m(CHAT_COPY.searchPeopleToMessage)} />
          <CommandPanel className="flex max-h-[min(24rem,60vh)] min-h-0 flex-col">
            <CommandList className="overflow-y-auto" data-chat-new-message="">
              {(value: string) => {
                const item = items.find((entry) => itemValue(entry) === value)!;
                return (
                  <CommandItem key={value} value={value} onClick={() => pick(item)}>
                    <span
                      className={cn(
                        "flex min-w-0 flex-1 items-center gap-2.5",
                        item.kind === "add" && "text-muted-foreground",
                      )}
                    >
                      {item.kind === "group" ? (
                        <>
                          <span className="flex size-6 items-center justify-center">
                            <UsersIcon className="size-4" />
                          </span>
                          {m(CHAT_COPY.newGroup)}
                        </>
                      ) : item.kind === "add" ? (
                        <>
                          <span className="flex size-6 items-center justify-center">
                            <UserPlusIcon className="size-4" />
                          </span>
                          {m(CHAT_COPY.addContactByQuery)}
                        </>
                      ) : (
                        <>
                          <ChatAvatar
                            userId={item.userId}
                            name={item.name}
                            size="sm"
                            className="mx-0.5"
                          />
                          <span className="min-w-0 truncate">{item.name}</span>
                          {item.external ? <ExternalBadge /> : null}
                        </>
                      )}
                    </span>
                  </CommandItem>
                );
              }}
            </CommandList>
          </CommandPanel>
        </Command>
      </CommandDialogPopup>
    </CommandDialog>
  );
}

/** Asks before blocking someone or deleting a contact. */
export function ChatConfirmDialog(props: {
  readonly title: string;
  readonly detail: string;
  readonly confirmLabel: string;
  readonly onConfirm: () => Promise<unknown>;
  readonly onClose: () => void;
  /** Extra choices under the detail, such as a checkbox. */
  readonly children?: ReactNode;
}) {
  const m = useMessages();
  const [busy, setBusy] = useState(false);
  return (
    <AlertDialog open onOpenChange={(open) => (open || busy ? undefined : props.onClose())}>
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>{props.title}</AlertDialogTitle>
          {props.detail === "" ? null : (
            <AlertDialogDescription>{props.detail}</AlertDialogDescription>
          )}
          {props.children}
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogClose disabled={busy} render={<Button variant="outline" disabled={busy} />}>
            {m(CHAT_COPY.cancel)}
          </AlertDialogClose>
          <Button
            variant="destructive"
            disabled={busy}
            onClick={() => {
              setBusy(true);
              void props.onConfirm().finally(() => {
                setBusy(false);
                props.onClose();
              });
            }}
          >
            {props.confirmLabel}
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}
