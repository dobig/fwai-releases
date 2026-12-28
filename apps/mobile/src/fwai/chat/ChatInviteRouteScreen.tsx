import { useAtomValue } from "@effect/atom-react";
import { StackActions, type StaticScreenProps, useNavigation } from "@react-navigation/native";
import {
  CHAT_COPY,
  chatBotCopy,
  chatCopy,
  chatFailureText,
  chatFailureTextWithOrganization,
  chatPersonName,
  RelayChatConversations,
} from "@t3tools/client-runtime/state/chat";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { RelayChatInvitePreview } from "@t3tools/contracts";
import { useMessages } from "gt-react-native";
import { useEffect, useEffectEvent, useState } from "react";
import { View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { Button } from "../../components/ui/Button";
import { EmptyState } from "../../components/ui/EmptyState";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { SettingsScreen } from "../../features/settings/components/SettingsScreen";
import { chat } from "../../state/chat";
import { useAtomCommand } from "../../state/use-atom-command";
import { currentOrganizationStore } from "../../features/cloud/fwaiAccount";
import {
  ChatAvatar,
  ChatGroupAvatar,
  reportChatOperationNotice,
  useOpenDirectMessage,
} from "./chatPeople";
import { useChatExternalContext } from "./useChatExternalContext";

type InviteState =
  | { readonly status: "loading" }
  | { readonly status: "failed"; readonly text: string }
  | { readonly status: "ready"; readonly preview: RelayChatInvitePreview };

type GroupPreview = NonNullable<RelayChatInvitePreview["group"]>;

/** A group link opened with messages on: the group and who sent it, and join it. */
function GroupInvite(props: {
  readonly token: string;
  readonly preview: RelayChatInvitePreview;
  readonly group: GroupPreview;
}) {
  const m = useMessages();
  const navigation = useNavigation();
  const joinGroup = useAtomCommand(chat.joinGroup, { reportFailure: false });
  const [joining, setJoining] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const { preview, group } = props;
  const context = useChatExternalContext("group", preview.refusal === "external_not_allowed");
  const title = group.title ?? m(CHAT_COPY.group);
  const inviter = chatPersonName(preview.inviterUsername, m);
  const open = (conversationId: string) =>
    navigation.dispatch(StackActions.replace("ChatConversation", { conversationId }));
  const refusal =
    preview.refusal === "removed"
      ? m(CHAT_COPY.removedNeedsInvitation)
      : preview.refusal === "group_full" || preview.refusal === "external_not_allowed"
        ? chatFailureText(preview.refusal, m, context)
        : null;
  const note =
    failure ??
    refusal ??
    (group.alreadyMember
      ? m(CHAT_COPY.alreadyInThisGroup)
      : [
          chatCopy.invitedBy(inviter, m),
          (group.botCount ?? 0) > 0
            ? `${chatCopy.memberCount(group.memberCount, m)} · ${chatBotCopy.aiCount(group.botCount!, m)}`
            : chatCopy.memberCount(group.memberCount, m),
          m(CHAT_COPY.joinedNote),
          group.hasExternalMembers ? m(CHAT_COPY.externalMembersNote) : null,
        ]
          .filter(Boolean)
          .join("\n"));
  const join = async () => {
    setJoining(true);
    const result = await joinGroup(props.token);
    if (result._tag === "Failure") {
      setJoining(false);
      setFailure(
        await chatFailureTextWithOrganization(
          RelayChatConversations.chatFailure(squashAtomCommandFailure(result)),
          m,
          currentOrganizationStore(),
          "group",
        ),
      );
      return;
    }
    open(result.value.id);
  };
  return (
    <View className="items-center gap-3">
      <ChatGroupAvatar conversationId={group.conversationId} title={title} size="lg" />
      <EmptyState
        variant="plain"
        title={title}
        detail={note}
        action={
          group.alreadyMember ? (
            <Button
              tone="primary"
              label={m(CHAT_COPY.openGroup)}
              onPress={() => open(group.conversationId)}
            />
          ) : refusal === null && failure === null ? (
            <Button
              tone="primary"
              loading={joining}
              disabled={joining}
              label={m(CHAT_COPY.joinGroup)}
              onPress={() => void join()}
            />
          ) : undefined
        }
      />
    </View>
  );
}

/** An add-contact link opened with messages on: who sent it, and accept to become contacts. */
function ContactInvite(props: { readonly token: string }) {
  const m = useMessages();
  const previewInvite = useAtomCommand(chat.previewInvite, { reportFailure: false });
  const acceptInvite = useAtomCommand(chat.acceptInvite, { reportFailure: false });
  const openDirectMessage = useOpenDirectMessage({ replace: true });
  const signedIn = useAtomValue(chat.preferencesValueAtom).signedIn;
  const [state, setState] = useState<InviteState>({ status: "loading" });
  const [accepting, setAccepting] = useState(false);
  const context = useChatExternalContext(
    "dm",
    state.status === "ready" && state.preview.refusal === "external_not_allowed",
  );
  const failureText = (result: Parameters<typeof squashAtomCommandFailure>[0], kind?: "dm") =>
    chatFailureTextWithOrganization(
      RelayChatConversations.chatFailure(squashAtomCommandFailure(result)),
      m,
      currentOrganizationStore(),
      kind,
    );
  const load = useEffectEvent((isActive: () => boolean) => {
    void previewInvite(props.token).then(async (result) => {
      if (!isActive()) return;
      const next: InviteState =
        result._tag === "Success"
          ? { status: "ready", preview: result.value }
          : { status: "failed", text: await failureText(result) };
      if (isActive()) setState(next);
    });
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the link from the relay once the account is signed in
  useEffect(() => {
    if (!signedIn) return;
    let active = true;
    load(() => active);
    return () => {
      active = false;
    };
  }, [signedIn]);

  if (state.status === "loading") return <AppActivityIndicator />;
  if (state.status === "failed") {
    return <EmptyState variant="plain" title={m(CHAT_COPY.addContactTitle)} detail={state.text} />;
  }
  const { preview } = state;
  if (preview.kind === "group" && preview.group !== undefined) {
    return <GroupInvite token={props.token} preview={preview} group={preview.group} />;
  }
  const inviter = chatPersonName(preview.inviterUsername, m);
  const note = preview.own
    ? m(CHAT_COPY.ownLink)
    : preview.refusal !== null && preview.refusal !== "own"
      ? chatFailureText(preview.refusal, m, context)
      : preview.alreadyContact
        ? m(CHAT_COPY.alreadyContact)
        : m(CHAT_COPY.addContactTitle);
  const canAccept =
    preview.kind === "contact" &&
    !preview.own &&
    preview.refusal === null &&
    !preview.alreadyContact;
  const accept = async () => {
    setAccepting(true);
    const result = await acceptInvite(props.token);
    if (result._tag === "Failure") {
      setAccepting(false);
      setState({ status: "failed", text: await failureText(result, "dm") });
      return;
    }
    await openDirectMessage(preview.inviterUserId);
  };
  return (
    <View className="items-center gap-3">
      <ChatAvatar userId={preview.inviterUserId} name={inviter} size="lg" />
      <EmptyState
        variant="plain"
        title={inviter}
        detail={note}
        action={
          canAccept ? (
            <Button
              tone="primary"
              loading={accepting}
              disabled={accepting}
              label={m(CHAT_COPY.accept)}
              onPress={() => void accept()}
            />
          ) : preview.kind === "contact" && preview.alreadyContact && !preview.own ? (
            <Button
              tone="primary"
              label={m(CHAT_COPY.message)}
              onPress={() => void openDirectMessage(preview.inviterUserId)}
            />
          ) : undefined
        }
      />
    </View>
  );
}

/**
 * `fwai://chat/invite/<token>`: with messages off, says so and offers to turn them on; with them
 * on, shows the add-contact or group link and accepts it.
 */
export function ChatInviteRouteScreen(props: StaticScreenProps<{ readonly token: string }>) {
  const m = useMessages();
  const preferences = useAtomValue(chat.preferencesValueAtom);
  const setEnabled = useAtomCommand(chat.setEnabled, { label: m(CHAT_COPY.saveFailed) });
  return (
    <SettingsScreen title={m(CHAT_COPY.inviteTitle)}>
      <ScreenScrollView
        contentInsetAdjustmentBehavior="automatic"
        contentContainerClassName="flex-grow justify-center"
        className="flex-1"
      >
        {!preferences.ready ? null : preferences.enabled ? (
          <ContactInvite key={props.route.params.token} token={props.route.params.token} />
        ) : (
          <EmptyState
            variant="plain"
            title={m(CHAT_COPY.inviteOffTitle)}
            detail={m(
              preferences.signedIn ? CHAT_COPY.inviteOffDescription : CHAT_COPY.signInFirst,
            )}
            action={
              preferences.signedIn ? (
                <Button
                  tone="primary"
                  loading={preferences.saving}
                  disabled={preferences.saving}
                  label={m(preferences.saving ? CHAT_COPY.turningOn : CHAT_COPY.turnOn)}
                  onPress={() => void setEnabled(true).then(reportChatOperationNotice)}
                />
              ) : undefined
            }
          />
        )}
      </ScreenScrollView>
    </SettingsScreen>
  );
}
