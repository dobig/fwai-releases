import { useAtomValue } from "@effect/atom-react";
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
import { promptLinkDeepLink } from "@t3tools/shared/promptLinks";
import { CHAT_INVITE_PATH_PREFIX } from "@t3tools/shared/threadInvites";
import { Navigate, useNavigate } from "@tanstack/react-router";
import { useMessages } from "gt-react";
import { MessageSquareIcon, SquarePenIcon } from "lucide-react";
import type { ReactNode } from "react";
import { useEffect, useEffectEvent, useState } from "react";

import { isElectron } from "~/env";
import { useFwaiAccount } from "~/fwaiAccount/useFwaiAccount";
import { isHostedStaticApp } from "~/hostedPairing";
import { workspaceAreaProps } from "~/lib/workspaceFocus";
import { chat } from "~/state/chat";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../../components/ui/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "../../components/ui/empty";
import { SidebarInset } from "../../components/ui/sidebar";
import { Spinner } from "../../components/ui/spinner";
import { WorkspacePageHeader } from "../../components/WorkspacePageHeader";
import {
  ChatAvatar,
  ChatListPlaceholder,
  GroupAvatar,
  reportChatOperationNotice,
  useOpenDirectMessage,
} from "./chatPeople";
import { FwaiChatContacts } from "./FwaiChatContacts";
import { FwaiChatConversation } from "./FwaiChatConversation";
import { NewMessageDialog } from "./FwaiChatDialogs";
import { chatOrganizationStore, useChatExternalContext } from "./useChatExternalContext";

function ChatPage(props: { readonly children: ReactNode }) {
  const m = useMessages();
  return (
    <SidebarInset
      {...workspaceAreaProps("home", 1, m(CHAT_COPY.messagesTab))}
      role="main"
      className="relative h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      {props.children}
    </SidebarInset>
  );
}

function EmptyPage(props: { readonly children: ReactNode }) {
  return (
    <ChatPage>
      {isElectron ? <WorkspacePageHeader electron /> : null}
      <Empty className="flex-1">{props.children}</Empty>
    </ChatPage>
  );
}

/** Messages home: nothing picked yet. */
function ChatHome() {
  const m = useMessages();
  const state = useAtomValue(chat.conversationsValueAtom);
  const [newOpen, setNewOpen] = useState(false);
  if (state.conversations.length > 0) {
    return (
      <EmptyPage>
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <MessageSquareIcon />
          </EmptyMedia>
          <EmptyDescription>{m(CHAT_COPY.selectConversation)}</EmptyDescription>
        </EmptyHeader>
      </EmptyPage>
    );
  }
  return (
    <EmptyPage>
      <EmptyHeader className="max-w-md">
        <EmptyTitle>{m(CHAT_COPY.emptyTitle)}</EmptyTitle>
        <EmptyDescription>{m(CHAT_COPY.emptyDescription)}</EmptyDescription>
      </EmptyHeader>
      <EmptyContent>
        <Button size="sm" onClick={() => setNewOpen(true)}>
          <SquarePenIcon />
          {m(CHAT_COPY.newMessage)}
        </Button>
      </EmptyContent>
      {newOpen ? <NewMessageDialog onClose={() => setNewOpen(false)} /> : null}
    </EmptyPage>
  );
}

/**
 * The switch, and whether it can be acted on yet. A page opened cold renders once the account is
 * signed in, but the relay session attaches a moment later and reads as signed out until then.
 */
function useChatSwitch() {
  const preferences = useAtomValue(chat.preferencesValueAtom);
  const account = useFwaiAccount();
  const restoring = account.status === "signedIn" && preferences.accountId !== account.user.id;
  return { preferences, ready: preferences.ready && !restoring };
}

/** Renders the page while the switch is on; with it off the chat pages do not exist. */
function WhenEnabled(props: { readonly children: ReactNode }) {
  const { preferences, ready } = useChatSwitch();
  if (!ready) return null;
  if (!preferences.enabled) return <Navigate to="/" replace />;
  return props.children;
}

export function FwaiChatHomePage() {
  return (
    <WhenEnabled>
      <ChatHome />
    </WhenEnabled>
  );
}

export function FwaiChatContactsPage() {
  return (
    <WhenEnabled>
      <ChatPage>
        <FwaiChatContacts />
      </ChatPage>
    </WhenEnabled>
  );
}

function ConversationRoute(props: { readonly conversationId: string }) {
  const m = useMessages();
  const summary = useAtomValue(chat.conversationAtom(props.conversationId));
  const list = useAtomValue(chat.conversationsValueAtom);
  if (summary === null) {
    return (
      <EmptyPage>
        {list.loaded ? (
          <EmptyHeader>
            <EmptyTitle>{m(CHAT_COPY.conversationMissing)}</EmptyTitle>
          </EmptyHeader>
        ) : (
          <ChatListPlaceholder
            loaded={false}
            failed={list.error._tag === "Some"}
            failedText={m(CHAT_COPY.conversationsFailed)}
            emptyText=""
            className="text-sm text-muted-foreground"
          />
        )}
      </EmptyPage>
    );
  }
  return (
    <ChatPage>
      <FwaiChatConversation summary={summary} />
    </ChatPage>
  );
}

export function FwaiChatConversationPage(props: { readonly conversationId: string }) {
  return (
    <WhenEnabled>
      <ConversationRoute conversationId={props.conversationId} />
    </WhenEnabled>
  );
}

type InviteState =
  | { readonly status: "loading" }
  | { readonly status: "failed"; readonly text: string }
  | { readonly status: "ready"; readonly preview: RelayChatInvitePreview };

/** An add-contact link opened with messages on: who sent it, and accept to become contacts. */
function ContactInvite(props: { readonly token: string }) {
  const m = useMessages();
  const previewInvite = useAtomCommand(chat.previewInvite, { reportFailure: false });
  const acceptInvite = useAtomCommand(chat.acceptInvite, { reportFailure: false });
  const openDirectMessage = useOpenDirectMessage();
  const [state, setState] = useState<InviteState>({ status: "loading" });
  const [accepting, setAccepting] = useState(false);
  const context = useChatExternalContext(
    "dm",
    state.status === "ready" && state.preview.refusal === "external_not_allowed",
  );
  // The session attaches a moment after sign-in, so a link opened cold must wait for it.
  const signedIn = useAtomValue(chat.preferencesValueAtom).signedIn;
  const load = useEffectEvent((isActive: () => boolean) => {
    void previewInvite(props.token).then(async (result) => {
      if (!isActive()) return;
      const next: InviteState =
        result._tag === "Success"
          ? { status: "ready", preview: result.value }
          : {
              status: "failed",
              text: await chatFailureTextWithOrganization(
                RelayChatConversations.chatFailure(squashAtomCommandFailure(result)),
                m,
                chatOrganizationStore(),
              ),
            };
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

  if (state.status === "loading") {
    return <Spinner className="size-5" />;
  }
  if (state.status === "failed") {
    return (
      <EmptyHeader className="max-w-md">
        <EmptyTitle>{m(CHAT_COPY.addContactTitle)}</EmptyTitle>
        <EmptyDescription>{state.text}</EmptyDescription>
      </EmptyHeader>
    );
  }
  const { preview } = state;
  if (preview.kind === "group") return <GroupInvite token={props.token} preview={preview} />;
  const inviter = chatPersonName(preview.inviterUsername, m);
  const accept = async () => {
    setAccepting(true);
    const result = await acceptInvite(props.token);
    if (result._tag === "Failure") {
      setAccepting(false);
      setState({
        status: "failed",
        text: await chatFailureTextWithOrganization(
          RelayChatConversations.chatFailure(squashAtomCommandFailure(result)),
          m,
          chatOrganizationStore(),
          "dm",
        ),
      });
      return;
    }
    await openDirectMessage(preview.inviterUserId);
  };
  const note = preview.own
    ? m(CHAT_COPY.ownLink)
    : preview.refusal !== null && preview.refusal !== "own"
      ? chatFailureText(preview.refusal, m, context)
      : preview.alreadyContact
        ? m(CHAT_COPY.alreadyContact)
        : null;
  const canAccept = !preview.own && preview.refusal === null && !preview.alreadyContact;
  return (
    <>
      <EmptyHeader className="max-w-md">
        <EmptyMedia>
          <ChatAvatar userId={preview.inviterUserId} name={inviter} size="lg" />
        </EmptyMedia>
        <EmptyTitle>{inviter}</EmptyTitle>
        <EmptyDescription>{note ?? m(CHAT_COPY.addContactTitle)}</EmptyDescription>
      </EmptyHeader>
      <EmptyContent className="flex-row justify-center">
        {canAccept ? (
          <Button size="sm" disabled={accepting} onClick={() => void accept()}>
            {m(CHAT_COPY.accept)}
          </Button>
        ) : null}
        {preview.alreadyContact && !preview.own ? (
          <Button size="sm" onClick={() => void openDirectMessage(preview.inviterUserId)}>
            {m(CHAT_COPY.message)}
          </Button>
        ) : null}
      </EmptyContent>
    </>
  );
}

/** A group link: the group as someone about to join sees it, and join. */
function GroupInvite(props: { readonly token: string; readonly preview: RelayChatInvitePreview }) {
  const m = useMessages();
  const joinGroup = useAtomCommand(chat.joinGroup, { reportFailure: false });
  const navigate = useNavigate();
  const [joining, setJoining] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { preview } = props;
  const context = useChatExternalContext("group", preview.refusal === "external_not_allowed");
  const group = preview.group;
  const title = group?.title ?? m(CHAT_COPY.group);
  const open = (conversationId: string) =>
    navigate({ to: "/chat/$conversationId", params: { conversationId } });
  const join = async () => {
    setJoining(true);
    const result = await joinGroup(props.token);
    if (result._tag === "Failure") {
      setJoining(false);
      setError(
        await chatFailureTextWithOrganization(
          RelayChatConversations.chatFailure(squashAtomCommandFailure(result)),
          m,
          chatOrganizationStore(),
          "group",
        ),
      );
      return;
    }
    await open(result.value.id);
  };
  const alreadyMember = group?.alreadyMember === true;
  const note =
    error ??
    (alreadyMember
      ? m(CHAT_COPY.alreadyInThisGroup)
      : preview.refusal === "removed"
        ? m(CHAT_COPY.removedNeedsInvitation)
        : preview.refusal !== null && preview.refusal !== "own"
          ? chatFailureText(preview.refusal, m, context)
          : null);
  const canJoin = !alreadyMember && preview.refusal === null && error === null;
  return (
    <>
      <EmptyHeader className="max-w-md">
        <EmptyMedia>
          <GroupAvatar
            conversationId={group?.conversationId ?? props.token}
            title={title}
            size="lg"
          />
        </EmptyMedia>
        <EmptyTitle>{title}</EmptyTitle>
        <EmptyDescription>
          {chatCopy.invitedBy(chatPersonName(preview.inviterUsername, m), m)}
          {group !== undefined ? ` · ${chatCopy.memberCount(group.memberCount, m)}` : ""}
          {(group?.botCount ?? 0) > 0 ? ` · ${chatBotCopy.aiCount(group!.botCount!, m)}` : ""}
        </EmptyDescription>
        {note !== null ? (
          <EmptyDescription role={error !== null ? "alert" : undefined}>{note}</EmptyDescription>
        ) : canJoin ? (
          <EmptyDescription>
            {m(CHAT_COPY.joinedNote)}
            {group?.hasExternalMembers === true ? ` ${m(CHAT_COPY.externalMembersNote)}` : ""}
          </EmptyDescription>
        ) : null}
      </EmptyHeader>
      <EmptyContent className="flex-row justify-center">
        {canJoin ? (
          <Button size="sm" disabled={joining} onClick={() => void join()}>
            {m(CHAT_COPY.joinGroup)}
          </Button>
        ) : null}
        {alreadyMember && group !== undefined ? (
          <Button size="sm" onClick={() => void open(group.conversationId)}>
            {m(CHAT_COPY.openGroup)}
          </Button>
        ) : null}
      </EmptyContent>
    </>
  );
}

/**
 * `/chat/invite/<token>`: with messages off, says so and offers to turn them on; with them on,
 * shows the add-contact link and accepts it, or the group link and joins it.
 */
export function FwaiChatInvitePage({ token }: { readonly token: string }) {
  const m = useMessages();
  const { preferences, ready } = useChatSwitch();
  const setEnabled = useAtomCommand(chat.setEnabled, { label: m(CHAT_COPY.saveFailed) });
  if (!ready) return null;
  if (preferences.enabled) {
    return (
      <EmptyPage>
        <ContactInvite key={token} token={token} />
      </EmptyPage>
    );
  }
  const deepLink = isHostedStaticApp()
    ? promptLinkDeepLink(`${CHAT_INVITE_PATH_PREFIX}${token}`)
    : null;
  return (
    <EmptyPage>
      <EmptyHeader className="max-w-md">
        <EmptyTitle>{m(CHAT_COPY.inviteOffTitle)}</EmptyTitle>
        <EmptyDescription>
          {m(preferences.signedIn ? CHAT_COPY.inviteOffDescription : CHAT_COPY.signInFirst)}
        </EmptyDescription>
      </EmptyHeader>
      <EmptyContent className="flex-row justify-center">
        {preferences.signedIn ? (
          <Button
            size="sm"
            disabled={preferences.saving}
            onClick={() => void setEnabled(true).then(reportChatOperationNotice)}
          >
            {m(preferences.saving ? CHAT_COPY.turningOn : CHAT_COPY.turnOn)}
          </Button>
        ) : null}
        {deepLink !== null ? (
          <Button size="sm" variant="outline" render={<a href={deepLink} />}>
            {m(
              /android|iphone|ipad/i.test(navigator.userAgent)
                ? CHAT_COPY.openInApp
                : CHAT_COPY.openInDesktopApp,
            )}
          </Button>
        ) : null}
      </EmptyContent>
    </EmptyPage>
  );
}
