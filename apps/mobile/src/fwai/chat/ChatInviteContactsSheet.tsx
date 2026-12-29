import { useAtomValue } from "@effect/atom-react";
import { type StaticScreenProps, useNavigation } from "@react-navigation/native";
import {
  CHAT_COPY,
  chatConversationTitle,
  chatCopy,
  chatFilterPeople,
  chatInvitationOutcomeText,
  chatInviteCandidates,
  chatPersonName,
  chatToggleInvitee,
  RelayChatConversations,
} from "@t3tools/client-runtime/state/chat";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { ChatConversationSummary, ChatInvitationOutcome } from "@t3tools/contracts";
import { useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import type { TextInputInstance } from "react-native";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { ListSection } from "../../components/ui/ListSection";
import { Notice } from "../../components/ui/Notice";
import { SearchField } from "../../components/ui/SearchField";
import { SelectionRow } from "../../components/ui/SelectionRow";
import { chat } from "../../state/chat";
import { useAtomCommand } from "../../state/use-atom-command";
import { alertChatFailure, ChatAvatar, useChatSelfId, useColleagueList } from "./chatPeople";

/** Past this many people the sheet offers a search field. */
const SEARCH_FROM = 8;
import { ChatSheet } from "./ChatSheet";

function InviteContacts(props: { readonly summary: ChatConversationSummary }) {
  const m = useMessages();
  const navigation = useNavigation();
  const selfId = useChatSelfId();
  const { summary } = props;
  const colleagues = useColleagueList();
  const contacts = useAtomValue(chat.contactsValueAtom);
  const group = useAtomValue(chat.groupAtom(summary.id));
  const inviteContacts = useAtomCommand(chat.inviteContacts, { reportFailure: false });
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [sending, setSending] = useState(false);
  const [outcomes, setOutcomes] = useState<ReadonlyArray<ChatInvitationOutcome>>([]);
  const [query, setQuery] = useState("");
  const searchRef = useRef<TextInputInstance | null>(null);
  const title = chatConversationTitle(summary, selfId, m);
  const candidates = chatInviteCandidates({
    colleagues: colleagues.status === "ready" ? colleagues.members : [],
    contacts: contacts.contacts,
    selfId,
    members: summary.members,
    pending: group.invitations,
    unknownAccounts: contacts.unknownAccounts,
    blocked: new Set(contacts.blocks.map((block) => block.userId)),
  });
  const names = new Map(candidates.map((person) => [person.userId, person.username]));
  const invitedCount = outcomes.filter((outcome) => outcome.outcome === "invited").length;
  // Someone not on fwai yet is marked so in the list; the notice does not say it again.
  const failures = outcomes.filter(
    (outcome) => outcome.outcome !== "invited" && outcome.outcome !== "unknown_account",
  );
  const shown = chatFilterPeople(candidates, query);
  const toggle = (userId: string) => setSelected((current) => chatToggleInvitee(current, userId));
  const send = async () => {
    const userIds = [...selected];
    if (userIds.length === 0) return;
    setSending(true);
    const result = await inviteContacts({ conversationId: summary.id, userIds });
    setSending(false);
    if (result._tag === "Failure") {
      const failure = squashAtomCommandFailure(result);
      alertChatFailure(failure);
      // Sent without an answer: the group's invitations show what happened.
      if (RelayChatConversations.chatFailure(failure) === "unknown") navigation.goBack();
      return;
    }
    if (result.value.every((outcome) => outcome.outcome === "invited")) {
      navigation.goBack();
      return;
    }
    setOutcomes(result.value);
    setSelected(new Set());
  };
  return (
    <ChatSheet
      title={m(CHAT_COPY.inviteContactsTitle)}
      subtitle={chatCopy.inviteContactsDetail(title, m)}
      onClose={() => navigation.goBack()}
      confirm={{
        label: chatCopy.inviteCount(selected.size, m),
        onPress: () => void send(),
        disabled: selected.size === 0 || sending,
        loading: sending,
      }}
    >
      {invitedCount > 0 || failures.length > 0 ? (
        // One summary: the people it names are still in the list below, marked.
        <Notice
          icon="info.circle"
          message={[
            invitedCount > 0 ? chatCopy.invitedCount(invitedCount, m) : null,
            ...failures.map(
              (outcome) =>
                `${chatPersonName(names.get(outcome.userId) ?? null, m)} · ${chatInvitationOutcomeText(outcome.outcome, m) ?? ""}`,
            ),
          ]
            .filter((line) => line !== null)
            .join("\n")}
        />
      ) : null}
      {candidates.length > SEARCH_FROM ? (
        <View>
          <SearchField
            inputRef={searchRef}
            autoFocus={false}
            accessibilityLabel={m(CHAT_COPY.searchPeople)}
            clearAccessibilityLabel={m(CHAT_COPY.clearSearch)}
            placeholder={m(CHAT_COPY.searchPeople)}
            value={query}
            onChangeText={setQuery}
          />
        </View>
      ) : null}
      {candidates.length === 0 ? (
        <Text textRole="footnote" className="px-2 pt-4 text-center text-foreground-muted">
          {colleagues.status === "loading" || !contacts.loaded
            ? m(CHAT_COPY.loading)
            : m(CHAT_COPY.noOneToInvite)}
        </Text>
      ) : (
        <ListSection>
          {shown.map((person, index) => {
            const name = chatPersonName(person.username, m);
            const pending = person.status === "pending";
            const unknown = person.status === "unknown";
            const kind = person.external ? CHAT_COPY.externalContact : CHAT_COPY.colleague;
            return (
              <SelectionRow
                key={person.userId}
                role="checkbox"
                leading={<ChatAvatar userId={person.userId} name={name} />}
                title={name}
                subtitle={m(
                  unknown ? CHAT_COPY.notOnFwai : pending ? CHAT_COPY.waitingToAccept : kind,
                )}
                selected={pending || selected.has(person.userId)}
                disabled={pending || unknown || sending}
                isLast={index === shown.length - 1}
                onPress={() => toggle(person.userId)}
              />
            );
          })}
        </ListSection>
      )}
    </ChatSheet>
  );
}

/** `ChatInviteContacts`: pick colleagues and contacts to invite into a group. */
export function ChatInviteContactsSheet(
  props: StaticScreenProps<{ readonly conversationId: string }>,
) {
  const m = useMessages();
  const navigation = useNavigation();
  const summary = useAtomValue(chat.conversationAtom(props.route.params.conversationId));
  if (summary === null || summary.kind !== "group") {
    return (
      <ChatSheet title={m(CHAT_COPY.inviteContactsTitle)} onClose={() => navigation.goBack()}>
        <Text textRole="footnote" className="pt-6 text-center text-foreground-muted">
          {m(CHAT_COPY.conversationMissing)}
        </Text>
      </ChatSheet>
    );
  }
  return <InviteContacts summary={summary} />;
}
