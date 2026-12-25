import { useAtomValue } from "@effect/atom-react";
import { StackActions, useNavigation } from "@react-navigation/native";
import {
  CHAT_CONTACT_REQUEST_COPY,
  CHAT_COPY,
  chatContactRequestCard,
  chatPersonName,
} from "@t3tools/client-runtime/state/chat";
import { useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import { type TextInputInstance, View } from "react-native";

import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRow } from "../../components/ui/ListRow";
import { ListSection } from "../../components/ui/ListSection";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { SearchField } from "../../components/ui/SearchField";
import { useOrganizationState } from "../../features/cloud/fwaiAccount";
import { SettingsScreen } from "../../features/settings/components/SettingsScreen";
import { chat } from "../../state/chat";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  ChatAvatar,
  reportChatResult,
  useChatSelfId,
  useColleagueList,
  useOpenDirectMessage,
} from "./chatPeople";
import { useContactRequestActions } from "./ChatContactRequestSheets";

/** Asks for a name, creates the group, shows it and opens its invite-contacts sheet. */
export function useCreateGroup() {
  const m = useMessages();
  const navigation = useNavigation();
  const createGroup = useAtomCommand(chat.createGroup, { reportFailure: false });
  return () =>
    Dialog.prompt({
      title: m(CHAT_COPY.newGroup),
      message: m(CHAT_COPY.newGroupDetail),
      placeholder: m(CHAT_COPY.groupName),
      initialValue: "",
      cancelText: m(CHAT_COPY.cancel),
      confirmText: m(CHAT_COPY.createGroup),
      onConfirm: (value) => {
        const title = value.trim();
        if (title.length === 0) return;
        void createGroup(title).then((result) => {
          if (result._tag === "Failure") {
            reportChatResult(result);
            return;
          }
          const params = { conversationId: result.value.id };
          navigation.dispatch(StackActions.replace("ChatConversation", params));
          navigation.navigate("ChatInviteContacts", params);
        });
      },
    });
}

/** Colleagues, external contacts and blocked people, as grouped rounded lists. */
export function ChatContactsScreen() {
  const m = useMessages();
  const navigation = useNavigation();
  const requests = useAtomValue(chat.contactRequestsValueAtom);
  const act = useContactRequestActions();
  const selfId = useChatSelfId();
  const organization = useOrganizationState();
  const colleagues = useColleagueList();
  const contacts = useAtomValue(chat.contactsValueAtom);
  const unblock = useAtomCommand(chat.unblock, { reportFailure: false });
  const refresh = useAtomCommand(chat.refresh, { reportFailure: false });
  const openDirectMessage = useOpenDirectMessage();
  const createGroup = useCreateGroup();
  const searchRef = useRef<TextInputInstance | null>(null);
  const [query, setQuery] = useState("");
  const needle = query.trim().toLowerCase();
  const matches = (name: string) => needle === "" || name.toLowerCase().includes(needle);
  const blocked = new Set(contacts.blocks.map((block) => block.userId));
  const organizationName =
    organization.status === "ready" ? organization.response.organization?.name : undefined;
  const colleagueRows =
    colleagues.status === "ready"
      ? colleagues.members.filter((member) => member.user_id !== selfId && matches(member.username))
      : [];
  const contactRows = contacts.contacts.filter((contact) =>
    matches(chatPersonName(contact.username, m)),
  );
  return (
    <SettingsScreen title={m(CHAT_COPY.contacts)}>
      <ScreenScrollView
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        className="flex-1"
      >
        <View className="gap-6 px-4 pt-2 pb-10">
          <SearchField
            inputRef={searchRef}
            autoFocus={false}
            accessibilityLabel={m(CHAT_COPY.searchPeopleToMessage)}
            clearAccessibilityLabel={m(CHAT_COPY.clearSearch)}
            placeholder={m(CHAT_COPY.searchPeopleToMessage)}
            value={query}
            onChangeText={setQuery}
          />
          {needle === "" ? (
            <ListSection>
              <ListActionRow
                icon="person.badge.plus"
                label={m(CHAT_CONTACT_REQUEST_COPY.addContact)}
                onPress={() => navigation.navigate("ChatAddContact")}
              />
              <ListActionRow icon="person.2" label={m(CHAT_COPY.newGroup)} onPress={createGroup} />
            </ListSection>
          ) : null}
          {colleagues.status === "none" || (needle !== "" && colleagueRows.length === 0) ? null : (
            <ListSection
              title={organizationName ?? m(CHAT_COPY.colleagues)}
              footer={
                colleagues.status === "failed"
                  ? m(CHAT_COPY.colleaguesFailed)
                  : colleagues.status === "loading"
                    ? m(CHAT_COPY.loading)
                    : undefined
              }
            >
              {colleagueRows.map((member) => (
                <ListRow
                  key={member.user_id}
                  leading={<ChatAvatar userId={member.user_id} name={member.username} />}
                  label={member.username}
                  {...(blocked.has(member.user_id) ? { detail: m(CHAT_COPY.blocked) } : {})}
                  onPress={() => void openDirectMessage(member.user_id)}
                />
              ))}
            </ListSection>
          )}
          {needle !== "" && contactRows.length === 0 ? null : (
            <ListSection
              title={m(CHAT_COPY.externalContacts)}
              footer={
                contacts.loaded
                  ? contacts.contacts.length === 0
                    ? m(CHAT_COPY.noExternalContacts)
                    : undefined
                  : contacts.error._tag === "Some"
                    ? m(CHAT_COPY.contactsFailed)
                    : m(CHAT_COPY.loading)
              }
            >
              {!contacts.loaded && contacts.error._tag === "Some" ? (
                <ListActionRow
                  icon="arrow.clockwise"
                  label={m(CHAT_COPY.tryAgain)}
                  onPress={() => void refresh(undefined)}
                />
              ) : null}
              {contactRows.map((contact) => {
                const name = chatPersonName(contact.username, m);
                return (
                  <ListRow
                    key={contact.userId}
                    leading={<ChatAvatar userId={contact.userId} name={name} />}
                    label={name}
                    detail={m(blocked.has(contact.userId) ? CHAT_COPY.blocked : CHAT_COPY.external)}
                    onPress={() => void openDirectMessage(contact.userId)}
                  />
                );
              })}
            </ListSection>
          )}
          {needle === "" && requests.outgoing.length > 0 ? (
            <ListSection title={m(CHAT_CONTACT_REQUEST_COPY.sentRequests)}>
              {requests.outgoing.map((request) => {
                const card = chatContactRequestCard(request, m);
                return (
                  <ListActionRow
                    key={card.id}
                    leading={<ChatAvatar userId={card.userId} name={card.name} />}
                    label={card.name}
                    description={card.detail}
                    detail={m(CHAT_CONTACT_REQUEST_COPY.withdraw)}
                    onPress={() => void act(card, "withdraw")}
                  />
                );
              })}
            </ListSection>
          ) : null}
          {needle === "" && contacts.blocks.length > 0 ? (
            <ListSection title={m(CHAT_COPY.blocked)}>
              {contacts.blocks.map((block) => {
                const name = chatPersonName(block.username, m);
                return (
                  <ListActionRow
                    key={block.userId}
                    leading={<ChatAvatar userId={block.userId} name={name} />}
                    label={name}
                    detail={m(CHAT_COPY.unblock)}
                    onPress={() => void unblock(block.userId).then(reportChatResult)}
                  />
                );
              })}
            </ListSection>
          ) : null}
        </View>
      </ScreenScrollView>
    </SettingsScreen>
  );
}
