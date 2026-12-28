import { useAtomValue } from "@effect/atom-react";
import { StackActions, useNavigation } from "@react-navigation/native";
import {
  colleagueListStore,
  type ColleagueListState,
} from "@t3tools/client-runtime/sharing/colleague-list";
import { colleagueAvatarColor, colleagueInitial } from "@t3tools/client-runtime/sharing/colleagues";
import {
  CHAT_COPY,
  chatFailureText,
  chatFailureTextWithOrganization,
  RelayChatConversations,
} from "@t3tools/client-runtime/state/chat";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { ChatConversationKind } from "@t3tools/contracts";
import { getMessages, useMessages } from "gt-react-native";
import { useSyncExternalStore } from "react";
import { Alert, View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import {
  currentOrganizationStore,
  signedInFwaiUserId,
  useFwaiAccount,
  useOrganizationDirectory,
} from "../../features/cloud/fwaiAccount";
import { chat } from "../../state/chat";
import { FWAI_CHAT_FIXTURE } from "./fwaiChatFixtureLayer";
import { useAtomCommand } from "../../state/use-atom-command";

const subscribeToNothing = () => () => undefined;
const NONE: ColleagueListState = { status: "none" };
const readNone = () => NONE;

/** The signed-in person's gateway user id, which the relay uses for chat too. */
function useSignedInChatSelfId(): string | null {
  return signedInFwaiUserId(useFwaiAccount());
}

/** The chat fixture's own person, who is nobody's account. */
function useFixtureSelfId(): string | null {
  return useAtomValue(chat.preferencesValueAtom).accountId ?? null;
}

export const useChatSelfId = FWAI_CHAT_FIXTURE ? useFixtureSelfId : useSignedInChatSelfId;

/** Everyone in the account's organization, read once per account and shared. */
export function useColleagueList(): ColleagueListState {
  const directory = useOrganizationDirectory();
  const store = directory === null ? null : colleagueListStore(directory);
  const state = useSyncExternalStore(
    store?.subscribe ?? subscribeToNothing,
    store?.get ?? readNone,
  );
  // Idempotent: repeated loads share one read.
  if (store !== null && state.status === "loading") void store.load();
  return state;
}

/** Whether a person is outside the organization; unknown while the colleague list loads. */
export function useIsExternal(userId: string | null): boolean | undefined {
  const colleagues = useColleagueList();
  if (userId === null) return undefined;
  // The fixture's people are one organization, which no directory lists.
  if (FWAI_CHAT_FIXTURE) return false;
  if (colleagues.status === "none") return true;
  if (colleagues.status !== "ready") return undefined;
  return !colleagues.members.some((member) => member.user_id === userId);
}

/**
 * Whether people are outside the organization, for many at once (a group's members, a timeline):
 * the colleague ids are gathered once instead of scanned per person.
 */
export function useExternalCheck(): (userId: string) => boolean | undefined {
  const colleagues = useColleagueList();
  if (FWAI_CHAT_FIXTURE) return () => false;
  if (colleagues.status === "none") return () => true;
  if (colleagues.status !== "ready") return () => undefined;
  const ids = new Set(colleagues.members.map((member) => member.user_id));
  return (userId) => !ids.has(userId);
}

/** A group's initial on a rounded square, coloured from its id like people's avatars. */
export function ChatGroupAvatar(props: {
  readonly conversationId: string;
  readonly title: string;
  readonly size?: "md" | "lg";
}) {
  const size = props.size === "lg" ? 40 : 32;
  return (
    <View
      accessible={false}
      className="items-center justify-center"
      style={{
        width: size,
        height: size,
        borderRadius: Math.round(size * 0.28),
        backgroundColor: colleagueAvatarColor(props.conversationId),
      }}
    >
      <Text className="font-t3-semibold text-white" style={{ fontSize: Math.round(size * 0.42) }}>
        {colleagueInitial(props.title)}
      </Text>
    </View>
  );
}

export function useIsBlocked(userId: string | null): boolean {
  const contacts = useAtomValue(chat.contactsValueAtom);
  return userId !== null && contacts.blocks.some((block) => block.userId === userId);
}

const SIZES = { sm: 20, md: 32, lg: 40 } as const;

export function ChatAvatar(props: {
  readonly userId: string;
  readonly name: string;
  readonly size?: keyof typeof SIZES;
}) {
  const size = SIZES[props.size ?? "md"];
  return (
    <View
      accessible={false}
      className="items-center justify-center rounded-full"
      style={{ width: size, height: size, backgroundColor: colleagueAvatarColor(props.userId) }}
    >
      <Text className="font-t3-medium text-white" style={{ fontSize: Math.round(size * 0.42) }}>
        {colleagueInitial(props.name)}
      </Text>
    </View>
  );
}

export function alertChatFailure(error: unknown, kind?: ChatConversationKind) {
  void (async () => {
    const m = await getMessages();
    const failure = RelayChatConversations.chatFailure(error);
    // Sent without an answer is not a failure: the next sync shows what happened.
    if (failure === "unknown") {
      Alert.alert(chatFailureText(failure, m));
      return;
    }
    const text = await chatFailureTextWithOrganization(
      failure,
      m,
      currentOrganizationStore(),
      kind,
    );
    Alert.alert(m(CHAT_COPY.actionFailed), text);
  })();
}

/**
 * fwai: a settings write on the message channel that found no network or got no answer says so;
 * any other failure is reported as before.
 */
export function reportChatOperationNotice(result: AtomCommandResult<unknown, unknown>) {
  if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
  const failure = RelayChatConversations.chatFailure(squashAtomCommandFailure(result));
  if (failure !== "unknown" && failure !== "no_network") return;
  void getMessages().then((m) => Alert.alert(chatFailureText(failure, m)));
}

/** While a list has nothing: loading, or why the first read failed with a way to read again. */
export function ChatLoadFailed(props: { readonly failed: boolean; readonly failedText: string }) {
  const messages = useMessages();
  const refresh = useAtomCommand(chat.refresh, { reportFailure: false });
  if (!props.failed) return <AppActivityIndicator />;
  return (
    <View accessibilityRole="alert" className="items-center gap-3 px-6">
      <Text textRole="footnote" className="text-center text-foreground-muted">
        {props.failedText}
      </Text>
      <Button label={messages(CHAT_COPY.tryAgain)} onPress={() => void refresh(undefined)} />
    </View>
  );
}

/** Alerts a failed chat command; a success says nothing. */
export function reportChatResult(result: AtomCommandResult<unknown, unknown>) {
  if (result._tag === "Failure") alertChatFailure(squashAtomCommandFailure(result));
}

/** Opens (or creates) the direct conversation with someone and shows it. */
export function useOpenDirectMessage(options?: { readonly replace?: boolean }) {
  const openDm = useAtomCommand(chat.openDm, { reportFailure: false });
  const navigation = useNavigation();
  return async (userId: string) => {
    const result = await openDm(userId);
    if (result._tag === "Failure") {
      alertChatFailure(squashAtomCommandFailure(result), "dm");
      return;
    }
    const params = { conversationId: result.value.id };
    if (options?.replace) navigation.dispatch(StackActions.replace("ChatConversation", params));
    else navigation.navigate("ChatConversation", params);
  };
}
