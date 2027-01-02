import { useAtomValue } from "@effect/atom-react";
import {
  colleagueListStore,
  type ColleagueListState,
} from "@t3tools/client-runtime/sharing/colleague-list";
import { colleagueAvatarColor, colleagueInitial } from "@t3tools/client-runtime/sharing/colleagues";
import {
  CHAT_BOT_COPY,
  CHAT_COPY,
  RelayChatConversations,
} from "@t3tools/client-runtime/state/chat";
import {
  chatFailureText,
  chatFailureTextWithOrganization,
} from "@t3tools/client-runtime/state/chat";
import type { ChatConversationKind } from "@t3tools/contracts";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { useNavigate } from "@tanstack/react-router";
import { getMessages, useMessages } from "gt-react";
import { BotIcon } from "lucide-react";
import { useSyncExternalStore } from "react";

import { cn } from "~/lib/utils";
import { chat } from "~/state/chat";
import { useAtomCommand } from "~/state/use-atom-command";
import { useOrganizationDirectory, useSignedInUserId } from "../../components/sharing/colleagues";
import { chatOrganizationStore } from "./useChatExternalContext";
import { FWAI_CHAT_FIXTURE } from "./fwaiChatFixtureLayer";
import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { useSidebarMobile } from "../../components/ui/sidebar";
import { Spinner } from "../../components/ui/spinner";
import { toastManager } from "../../components/ui/toast";

const subscribeToNothing = () => () => undefined;
const NONE: ColleagueListState = { status: "none" };
const readNone = () => NONE;

/** The chat fixture's own person, who is nobody's account. */
function useFixtureSelfId(): string | null {
  return useAtomValue(chat.preferencesValueAtom).accountId ?? null;
}

/** The signed-in person's gateway user id, which the relay uses for chat too. */
export const useChatSelfId = FWAI_CHAT_FIXTURE ? useFixtureSelfId : useSignedInUserId;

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

export function useIsBlocked(userId: string | null): boolean {
  const contacts = useAtomValue(chat.contactsValueAtom);
  return userId !== null && contacts.blocks.some((block) => block.userId === userId);
}

const AVATAR_SIZES = {
  xs: "size-4 text-4xs",
  sm: "size-5 text-2xs",
  md: "size-7 text-xs",
  row: "size-8 text-sm",
  lg: "size-10 text-sm",
} as const;

/** An initial-letter avatar coloured from the user id, as colleagues look everywhere else. */
export function ChatAvatar(props: {
  readonly userId: string;
  readonly name: string;
  readonly size?: keyof typeof AVATAR_SIZES;
  readonly className?: string;
}) {
  return (
    <span
      aria-hidden
      className={cn(
        "inline-flex shrink-0 select-none items-center justify-center rounded-full font-medium text-white",
        AVATAR_SIZES[props.size ?? "sm"],
        props.className,
      )}
      style={{ backgroundColor: colleagueAvatarColor(props.userId) }}
    >
      {colleagueInitial(props.name)}
    </span>
  );
}

const BOT_AVATAR_SIZES = {
  xs: "size-4 rounded-[5px] text-4xs",
  sm: "size-5 rounded-md text-2xs",
  md: "size-7 rounded-lg text-xs",
  row: "size-8 rounded-lg text-sm",
} as const;

/** A rounded square, coloured from the bot id: people are round, AIs are not. */
export function BotAvatar(props: {
  readonly botId: string;
  readonly name: string;
  readonly size?: keyof typeof BOT_AVATAR_SIZES;
  readonly className?: string;
}) {
  const size = props.size ?? "sm";
  return (
    <span
      aria-hidden
      className={cn(
        "inline-flex shrink-0 select-none items-center justify-center font-medium text-white",
        BOT_AVATAR_SIZES[size],
        props.className,
      )}
      style={{ backgroundColor: colleagueAvatarColor(props.botId) }}
    >
      {size === "md" || size === "row" ? (
        <BotIcon className="size-4" />
      ) : (
        props.name.slice(0, 1).toUpperCase()
      )}
    </span>
  );
}

const GROUP_AVATAR_SIZES = {
  xs: "size-4 rounded-sm text-4xs",
  sm: "size-5 rounded-md text-2xs",
  row: "size-8 rounded-lg text-sm",
  lg: "size-10 rounded-xl text-base",
} as const;

/** A group's initial on a rounded square, coloured from its id like people's avatars. */
export function GroupAvatar(props: {
  readonly conversationId: string;
  readonly title: string;
  readonly size?: keyof typeof GROUP_AVATAR_SIZES;
}) {
  return (
    <span
      aria-hidden
      className={cn(
        "inline-flex shrink-0 select-none items-center justify-center font-semibold text-white",
        GROUP_AVATAR_SIZES[props.size ?? "row"],
      )}
      style={{ backgroundColor: colleagueAvatarColor(props.conversationId) }}
    >
      {colleagueInitial(props.title)}
    </span>
  );
}

/** "External" after a name: this person is outside the reader's organization. */
export function ExternalBadge() {
  const messages = useMessages();
  return (
    <Badge variant="warning" size="sm" className="self-center">
      {messages(CHAT_COPY.external)}
    </Badge>
  );
}

/** "AI" after an AI's name. */
export function AiBadge() {
  const messages = useMessages();
  return (
    <Badge variant="info" size="sm" className="self-center">
      {messages(CHAT_BOT_COPY.ai)}
    </Badge>
  );
}

function toastChatFailure(error: unknown, title?: string, kind?: ChatConversationKind) {
  void (async () => {
    const m = await getMessages();
    const failure = RelayChatConversations.chatFailure(error);
    // Sent without an answer is not a failure: the next sync shows what happened.
    if (failure === "unknown") {
      toastManager.add({ type: "info", title: chatFailureText(failure, m) });
      return;
    }
    const description = await chatFailureTextWithOrganization(
      failure,
      m,
      chatOrganizationStore(),
      kind,
    );
    toastManager.add({ type: "error", title: title ?? m(CHAT_COPY.actionFailed), description });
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
  void getMessages().then((m) =>
    toastManager.add({
      type: failure === "unknown" ? "info" : "error",
      title: chatFailureText(failure, m),
    }),
  );
}

/**
 * What a list shows while it has nothing: loading, or why the first read failed with a way to
 * read again.
 */
export function ChatListPlaceholder(props: {
  readonly loaded: boolean;
  readonly failed: boolean;
  readonly failedText: string;
  readonly emptyText: string;
  readonly className?: string;
}) {
  const messages = useMessages();
  const refresh = useAtomCommand(chat.refresh, { reportFailure: false });
  if (!props.loaded && props.failed) {
    return (
      <div
        role="alert"
        className={cn("flex flex-col items-center gap-2 text-center", props.className)}
      >
        <span>{props.failedText}</span>
        <Button size="xs" variant="outline" onClick={() => void refresh(undefined)}>
          {messages(CHAT_COPY.tryAgain)}
        </Button>
      </div>
    );
  }
  return (
    <div className={cn("flex justify-center text-center", props.className)}>
      {props.loaded ? (
        props.emptyText
      ) : (
        <Spinner className="size-4" aria-label={messages(CHAT_COPY.loading)} />
      )}
    </div>
  );
}

/** Closes the sidebar drawer of narrow windows, as thread rows do once one is picked. */
export function useCloseMobileSidebar() {
  const { isMobile, setOpenMobile } = useSidebarMobile();
  return () => {
    if (isMobile) setOpenMobile(false);
  };
}

/** Toasts a failed chat command; a success says nothing. */
export function reportChatResult(result: AtomCommandResult<unknown, unknown>) {
  if (result._tag === "Failure") toastChatFailure(squashAtomCommandFailure(result));
}

/** Opens (or creates) the direct conversation with someone and shows it. */
export function useOpenDirectMessage() {
  const openDm = useAtomCommand(chat.openDm, { reportFailure: false });
  const navigate = useNavigate();
  const messages = useMessages();
  return async (userId: string) => {
    const result = await openDm(userId);
    if (result._tag === "Failure") {
      toastChatFailure(squashAtomCommandFailure(result), messages(CHAT_COPY.actionFailed), "dm");
      return;
    }
    await navigate({
      to: "/chat/$conversationId",
      params: { conversationId: result.value.id },
    });
  };
}
