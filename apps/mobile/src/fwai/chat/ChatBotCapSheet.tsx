import { useAtomValue } from "@effect/atom-react";
import { type StaticScreenProps, useNavigation } from "@react-navigation/native";
import {
  CHAT_BOT_CAP_COPY,
  CHAT_BOT_CAP_PERMISSIONS,
  CHAT_COPY,
  chatBotCapAllowed,
  chatBotCapFrom,
  chatBotCapOffCount,
  chatCanSetBotCap,
  chatGroupAccess,
} from "@t3tools/client-runtime/state/chat";
import type { ChatConversationSummary, ChatGroupPermission } from "@t3tools/contracts";
import { FWAI_PERMISSION_DESCRIPTIONS } from "@t3tools/shared/fwaiPermissionsCopy";
import { useMessages } from "gt-react-native";
import { useState } from "react";

import { AppText as Text } from "../../components/ui/AppText";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListSection } from "../../components/ui/ListSection";
import { ListToggleRow } from "../../components/ui/ListToggleRow";
import { chat } from "../../state/chat";
import { useAtomCommand } from "../../state/use-atom-command";
import { reportChatResult, useChatSelfId } from "./chatPeople";
import { ChatSheet } from "./ChatSheet";

// fwai: the group's cap on its AIs (`chat.bots.cap`): a row in group info, and `ChatBotCap`, where
// its owner and admins turn permissions off for every AI at once. Each switch saves on its own.

/** The group info row; shown to whoever may change the cap, and to every member once one is set. */
export function ChatBotCapRow(props: {
  readonly summary: ChatConversationSummary;
  readonly member: boolean;
}) {
  const m = useMessages();
  const navigation = useNavigation();
  const selfId = useChatSelfId();
  const group = useAtomValue(chat.groupAtom(props.summary.id));
  const canSet = props.member && chatCanSetBotCap(chatGroupAccess(props.summary, selfId));
  if (!props.member || (!canSet && group.botCap === null)) return null;
  const off = chatBotCapOffCount(group.botCap);
  return (
    <ListSection>
      <ListActionRow
        icon="exclamationmark.shield"
        label={m(CHAT_BOT_CAP_COPY.title)}
        detail={
          !group.loaded
            ? m(CHAT_COPY.loading)
            : off === 0
              ? m(CHAT_BOT_CAP_COPY.none)
              : m(CHAT_BOT_CAP_COPY.limited(off))
        }
        onPress={() => navigation.navigate("ChatBotCap", { conversationId: props.summary.id })}
      />
    </ListSection>
  );
}

function BotCap(props: { readonly summary: ChatConversationSummary }) {
  const m = useMessages();
  const navigation = useNavigation();
  const selfId = useChatSelfId();
  const group = useAtomValue(chat.groupAtom(props.summary.id));
  const setCap = useAtomCommand(chat.setBotCap, { reportFailure: false });
  const [busy, setBusy] = useState(false);
  const canSet =
    props.summary.state === "active" &&
    props.summary.readonlyReason !== "dissolved" &&
    chatCanSetBotCap(chatGroupAccess(props.summary, selfId));
  const allowed = chatBotCapAllowed(group.botCap);
  const toggle = async (permission: ChatGroupPermission, on: boolean) => {
    const next = new Set(allowed);
    if (on) next.add(permission);
    else next.delete(permission);
    setBusy(true);
    reportChatResult(await setCap({ conversationId: props.summary.id, cap: chatBotCapFrom(next) }));
    setBusy(false);
  };
  return (
    <ChatSheet title={m(CHAT_BOT_CAP_COPY.title)} onClose={() => navigation.goBack()}>
      <Text textRole="footnote" className="px-2 text-foreground-muted">
        {m(canSet ? CHAT_BOT_CAP_COPY.detail : CHAT_BOT_CAP_COPY.readOnly)}
      </Text>
      <ListSection>
        {CHAT_BOT_CAP_PERMISSIONS.map((permission) => (
          <ListToggleRow
            key={permission}
            label={m(FWAI_PERMISSION_DESCRIPTIONS[permission])}
            value={allowed.has(permission)}
            disabled={!canSet || busy || !group.loaded}
            onValueChange={(on) => void toggle(permission, on)}
          />
        ))}
      </ListSection>
    </ChatSheet>
  );
}

/** `ChatBotCap`: the group's limits on its AIs. */
export function ChatBotCapSheet(props: StaticScreenProps<{ readonly conversationId: string }>) {
  const m = useMessages();
  const navigation = useNavigation();
  const summary = useAtomValue(chat.conversationAtom(props.route.params.conversationId));
  if (summary === null || summary.kind !== "group") {
    return (
      <ChatSheet title={m(CHAT_BOT_CAP_COPY.title)} onClose={() => navigation.goBack()}>
        <Text textRole="footnote" className="pt-6 text-center text-foreground-muted">
          {m(CHAT_COPY.conversationMissing)}
        </Text>
      </ChatSheet>
    );
  }
  return <BotCap summary={summary} />;
}
