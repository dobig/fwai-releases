import { useAtomValue } from "@effect/atom-react";
import { type StaticScreenProps, useNavigation } from "@react-navigation/native";
import {
  CHAT_CONTACT_REQUEST_COPY,
  CHAT_COPY,
  type ChatContactRequestAction,
  type ChatContactRequestCard,
  chatAddContactOutcomeText,
  chatAddContactSucceeded,
  chatContactRequestCard,
  chatContactRequestCopy,
  chatActionEnd,
  chatFailureTextWithOrganization,
  RelayChatConversations,
  type ChatActionEnd,
} from "@t3tools/client-runtime/state/chat";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { DEFAULT_HOSTED_APP_URL } from "@t3tools/shared/connectAuth";
import { chatInviteUrl } from "@t3tools/shared/threadInvites";
import { useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, Share, View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListSection } from "../../components/ui/ListSection";
import { Menu } from "../../components/ui/Menu";
import { RowPressable } from "../../components/ui/RowPressable";
import { SymbolView } from "../../components/ui/AppSymbol";
import { copyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { chat } from "../../state/chat";
import { useAtomCommand } from "../../state/use-atom-command";
import { showChatNotice } from "./chatNotice";
import { currentOrganizationStore } from "../../features/cloud/fwaiAccount";
import { ChatAvatar, reportChatResult } from "./chatPeople";
import { ChatSheet } from "./ChatSheet";

/**
 * Makes a one-use add-contact link and copies it or hands it to the share sheet. Returns why it
 * could not, such as an organization that keeps contacts inside it, or null once handed over.
 */
function useAddContactLink() {
  const m = useMessages();
  const create = useAtomCommand(chat.createContactInvite, { reportFailure: false });
  return async (to: "copy" | "share"): Promise<string | null> => {
    const result = await create(undefined);
    if (result._tag === "Failure") {
      return chatFailureTextWithOrganization(
        RelayChatConversations.chatFailure(squashAtomCommandFailure(result)),
        m,
        currentOrganizationStore(),
      );
    }
    const url = chatInviteUrl(DEFAULT_HOSTED_APP_URL, result.value.token);
    if (to === "copy") copyTextWithHaptic(url);
    else await Share.share({ message: `${m(CHAT_COPY.addContactLinkDetail)}\n${url}`, url });
    return null;
  };
}

/** `ChatAddContact`: an exact username or email, then what asking did. */
export function ChatAddContactSheet() {
  const m = useMessages();
  const navigation = useNavigation();
  const add = useAtomCommand(chat.addContact, { reportFailure: false });
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ readonly ok: boolean; readonly text: string } | null>(
    null,
  );
  const handLink = useAddContactLink();
  const [link, setLink] = useState<
    "idle" | "copying" | "sharing" | "copied" | { readonly refused: string }
  >("idle");
  const linkAction = (to: "copy" | "share") => {
    setLink(to === "copy" ? "copying" : "sharing");
    void handLink(to).then((refused) =>
      setLink(refused !== null ? { refused } : to === "copy" ? "copied" : "idle"),
    );
  };
  const submit = async () => {
    const trimmed = query.trim();
    if (trimmed.length === 0 || busy) return;
    setBusy(true);
    const answer = await add(trimmed);
    setBusy(false);
    if (answer._tag === "Failure") {
      setResult({
        ok: false,
        text: await chatFailureTextWithOrganization(
          RelayChatConversations.chatFailure(squashAtomCommandFailure(answer)),
          m,
          currentOrganizationStore(),
          "dm",
        ),
      });
      return;
    }
    const { outcome, person } = answer.value;
    setResult({
      ok: chatAddContactSucceeded(outcome),
      text: chatAddContactOutcomeText(outcome, person?.username ?? null, m),
    });
    if (outcome === "sent" || outcome === "contact_added") setQuery("");
  };
  return (
    <ChatSheet
      title={m(CHAT_CONTACT_REQUEST_COPY.addContactTitle)}
      onClose={() => navigation.goBack()}
      confirm={{
        label: m(CHAT_CONTACT_REQUEST_COPY.sendRequest),
        onPress: () => void submit(),
        disabled: busy || query.trim().length === 0,
        loading: busy,
      }}
    >
      <ListSection footer={m(CHAT_CONTACT_REQUEST_COPY.addContactDetail)}>
        <View className="bg-grouped-card px-4 py-1">
          <TextInput
            accessibilityLabel={m(CHAT_CONTACT_REQUEST_COPY.query)}
            placeholder={m(CHAT_CONTACT_REQUEST_COPY.query)}
            placeholderTextColorClassName="accent-foreground-muted"
            autoFocus
            autoCapitalize="none"
            autoCorrect={false}
            keyboardType="email-address"
            returnKeyType="send"
            maxLength={320}
            value={query}
            onChangeText={(text) => {
              setQuery(text);
              setResult(null);
            }}
            onSubmitEditing={() => void submit()}
            className="min-h-11 border-0 bg-transparent py-2.5 text-base text-foreground"
          />
        </View>
      </ListSection>
      <ListSection {...(typeof link === "object" ? { footer: link.refused } : {})}>
        <ListActionRow
          icon={link === "copied" ? "checkmark" : "link"}
          label={m(link === "copied" ? CHAT_COPY.linkCopied : CHAT_COPY.copyAddContactLink)}
          loading={link === "copying"}
          disabled={typeof link === "object" || link === "sharing"}
          onPress={() => linkAction("copy")}
        />
        <ListActionRow
          icon="square.and.arrow.up"
          label={m(CHAT_COPY.shareLink)}
          loading={link === "sharing"}
          disabled={typeof link === "object" || link === "copying"}
          onPress={() => linkAction("share")}
        />
      </ListSection>
      {result !== null ? (
        <Text
          textRole="footnote"
          accessibilityLiveRegion="polite"
          className={
            result.ok
              ? "px-2 text-center text-foreground-muted"
              : "px-2 text-center text-danger-foreground"
          }
        >
          {result.text}
        </Text>
      ) : null}
    </ChatSheet>
  );
}

/** Accept, ignore, block or withdraw; returns how it ended. */
export function useContactRequestActions() {
  const m = useMessages();
  const accept = useAtomCommand(chat.acceptContactRequest, { reportFailure: false });
  const ignore = useAtomCommand(chat.ignoreContactRequest, { reportFailure: false });
  const block = useAtomCommand(chat.blockContactRequest, { reportFailure: false });
  const withdraw = useAtomCommand(chat.withdrawContactRequest, { reportFailure: false });
  return async (
    card: ChatContactRequestCard,
    action: ChatContactRequestAction,
  ): Promise<ChatActionEnd> => {
    const result = await { accept, ignore, block, withdraw }[action](card.id);
    if (result._tag === "Failure") {
      reportChatResult(result);
      return chatActionEnd(result);
    }
    const note =
      action === "accept"
        ? chatContactRequestCopy.accepted(card.name, m)
        : action === "ignore"
          ? chatContactRequestCopy.ignored(card.name, m)
          : action === "block"
            ? chatContactRequestCopy.blocked(card.name, m)
            : null;
    if (note !== null) showChatNotice(note);
    return "done";
  };
}

const ACTION_LABEL = {
  accept: CHAT_CONTACT_REQUEST_COPY.accept,
  ignore: CHAT_CONTACT_REQUEST_COPY.ignore,
  block: CHAT_CONTACT_REQUEST_COPY.block,
  withdraw: CHAT_CONTACT_REQUEST_COPY.withdraw,
};

/**
 * The answer buttons of an incoming request, accept last. On a card, block waits in a "…" menu
 * so it does not weigh as much as answering.
 */
function RequestActions(props: {
  readonly card: ChatContactRequestCard;
  readonly onDone?: () => void;
  readonly blockInMenu?: boolean;
}) {
  const m = useMessages();
  const act = useContactRequestActions();
  const [busy, setBusy] = useState<ChatContactRequestAction | null>(null);
  const run = (action: ChatContactRequestAction) => {
    setBusy(action);
    void act(props.card, action).then((end) => {
      // Unknown closes the sheet too; a card waits for the next sync to show what happened.
      if (end !== "failed") props.onDone?.();
      if (end !== "done") setBusy(null);
    });
  };
  const order: ReadonlyArray<ChatContactRequestAction> = props.blockInMenu
    ? ["ignore", "accept"]
    : ["block", "ignore", "accept"];
  return (
    <View className="flex-row items-center justify-end gap-2">
      {props.blockInMenu && props.card.actions.includes("block") ? (
        <Menu
          accessibilityLabel={m(CHAT_CONTACT_REQUEST_COPY.moreActions)}
          actions={[
            {
              id: "block",
              title: m(CHAT_CONTACT_REQUEST_COPY.block),
              attributes: { destructive: true },
            },
          ]}
          onPressAction={() => run("block")}
        >
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={m(CHAT_CONTACT_REQUEST_COPY.moreActions)}
            disabled={busy !== null}
            className="me-auto size-9 items-center justify-center rounded-full active:bg-subtle"
          >
            <SymbolView name="ellipsis" size={16} tintColorClassName="accent-foreground-muted" />
          </Pressable>
        </Menu>
      ) : null}
      {order
        .filter((action) => props.card.actions.includes(action))
        .map((action) => (
          <Button
            key={action}
            size="compact"
            {...(action === "accept" ? { tone: "primary" as const } : {})}
            label={m(ACTION_LABEL[action])}
            loading={busy === action}
            disabled={busy !== null}
            onPress={() => run(action)}
          />
        ))}
    </View>
  );
}

/** A contact request at the top of the Messages tab, like a group invitation. */
export function ContactRequestCardView(props: { readonly card: ChatContactRequestCard }) {
  const navigation = useNavigation();
  const { card } = props;
  return (
    <View className="mx-4 mb-3 overflow-hidden rounded-2xl border-continuous bg-grouped-card">
      <RowPressable
        accessibilityRole="button"
        accessibilityLabel={[card.detail, card.name].join(", ")}
        onPress={() => navigation.navigate("ChatContactRequest", { requestId: card.id })}
        className="flex-row items-center gap-3 px-4 pt-3 pb-2"
      >
        <ChatAvatar userId={card.userId} name={card.name} size="lg" />
        <View className="min-w-0 flex-1 gap-0.5">
          <Text textRole="body" numberOfLines={1} className="font-t3-medium text-foreground">
            {card.name}
          </Text>
          <Text textRole="footnote" numberOfLines={2} className="text-foreground-muted">
            {card.detail}
          </Text>
        </View>
        <SymbolView name="chevron.right" size={14} tintColorClassName="accent-icon-muted" />
      </RowPressable>
      <View className="px-4 pb-3">
        <RequestActions card={card} blockInMenu />
      </View>
    </View>
  );
}

/** `ChatContactRequest`: what a contact request's push notification opens. */
export function ChatContactRequestSheet(props: StaticScreenProps<{ readonly requestId: string }>) {
  const m = useMessages();
  const navigation = useNavigation();
  const state = useAtomValue(chat.contactRequestsValueAtom);
  const { requestId } = props.route.params;
  const request = state.incoming.find((item) => item.id === requestId);
  const close = () => navigation.goBack();
  const card = request === undefined ? null : chatContactRequestCard(request, m);
  return (
    <ChatSheet title={m(CHAT_CONTACT_REQUEST_COPY.contactRequest)} onClose={close}>
      {card === null ? (
        state.loaded ? (
          <Text textRole="footnote" className="pt-6 text-center text-foreground-muted">
            {m(CHAT_CONTACT_REQUEST_COPY.requestGone)}
          </Text>
        ) : (
          <View className="pt-8">
            <AppActivityIndicator />
          </View>
        )
      ) : (
        <View className="gap-4 rounded-2xl border-continuous bg-grouped-card p-4">
          <View className="flex-row items-center gap-3">
            <ChatAvatar userId={card.userId} name={card.name} size="lg" />
            <Text
              textRole="body"
              numberOfLines={1}
              className="min-w-0 flex-1 font-t3-medium text-foreground"
            >
              {card.name}
            </Text>
          </View>
          <RequestActions card={card} onDone={close} />
        </View>
      )}
    </ChatSheet>
  );
}
