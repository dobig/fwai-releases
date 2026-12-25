import { useAtomValue } from "@effect/atom-react";
import { type StaticScreenProps, useNavigation } from "@react-navigation/native";
import {
  CHAT_COPY,
  chatConversationTitle,
  CHAT_DAY_SECONDS,
  CHAT_GROUP_LINK_EXPIRY_DAYS,
  CHAT_GROUP_LINK_USES,
  chatCopy,
  chatPersonLabel,
  RelayChatConversations,
} from "@t3tools/client-runtime/state/chat";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { ChatConversationSummary, ChatGroupLink } from "@t3tools/contracts";
import { DEFAULT_HOSTED_APP_URL } from "@t3tools/shared/connectAuth";
import { chatInviteUrl } from "@t3tools/shared/threadInvites";
import * as Clipboard from "expo-clipboard";
import { useLocale, useMessages } from "gt-react-native";
import { useState } from "react";
import { Share, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListSection } from "../../components/ui/ListSection";
import { Menu } from "../../components/ui/Menu";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { SymbolView } from "../../components/ui/AppSymbol";
import { chat } from "../../state/chat";
import { useAtomCommand } from "../../state/use-atom-command";
import { alertChatFailure, reportChatResult, useChatSelfId } from "./chatPeople";
import { ChatSheet } from "./ChatSheet";

type ExpiryDays = (typeof CHAT_GROUP_LINK_EXPIRY_DAYS)[number];
type Uses = (typeof CHAT_GROUP_LINK_USES)[number];

function LiveLinkRow(props: {
  readonly link: ChatGroupLink;
  readonly selfId: string | null;
  readonly onRevoke: () => void;
}) {
  const m = useMessages();
  const locale = useLocale();
  const { link } = props;
  const expires = new Date(link.expiresAt).toLocaleDateString(locale, {
    month: "short",
    day: "numeric",
  });
  const label = chatCopy.linkUsage(link.useCount, link.maxUses, m);
  return (
    <Menu
      accessibilityLabel={`${label}, ${expires}`}
      title={label}
      actions={[{ id: "revoke", title: m(CHAT_COPY.revoke), attributes: { destructive: true } }]}
      onPressAction={() => props.onRevoke()}
    >
      <ListRowLayout
        icon="link"
        label={label}
        description={`${chatPersonLabel({ userId: link.createdBy, username: link.createdByUsername }, props.selfId, m)} · ${expires}`}
        accessory={
          <SymbolView name="ellipsis" size={16} tintColorClassName="accent-foreground-muted" />
        }
      />
    </Menu>
  );
}

function GroupLink(props: { readonly summary: ChatConversationSummary }) {
  const m = useMessages();
  const navigation = useNavigation();
  const selfId = useChatSelfId();
  const { summary } = props;
  const group = useAtomValue(chat.groupAtom(summary.id));
  const createGroupLink = useAtomCommand(chat.createGroupLink, { reportFailure: false });
  const revokeGroupLink = useAtomCommand(chat.revokeGroupLink, { reportFailure: false });
  const [days, setDays] = useState<ExpiryDays>(7);
  const [uses, setUses] = useState<Uses>(10);
  const [creating, setCreating] = useState(false);
  const [url, setUrl] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const title = chatConversationTitle(summary, selfId, m);
  const manager = RelayChatConversations.chatCanManage(summary, selfId, "chat.links.manage");
  const dayLabels: Record<ExpiryDays, string> = {
    1: m(CHAT_COPY.oneDay),
    7: m(CHAT_COPY.sevenDays),
    30: m(CHAT_COPY.thirtyDays),
  };
  const make = async () => {
    setCreating(true);
    const result = await createGroupLink({
      conversationId: summary.id,
      expiresInSeconds: days * CHAT_DAY_SECONDS,
      maxUses: uses,
    });
    setCreating(false);
    if (result._tag === "Failure") {
      alertChatFailure(squashAtomCommandFailure(result));
      return;
    }
    setCopied(false);
    setUrl(chatInviteUrl(DEFAULT_HOSTED_APP_URL, result.value.token));
  };
  const copy = (value: string) =>
    void Clipboard.setStringAsync(value).then(
      () => setCopied(true),
      () => undefined,
    );
  const share = (value: string) =>
    void Share.share({ message: `${chatCopy.groupLinkDetail(title, m)}\n${value}`, url: value });

  return (
    <ChatSheet title={m(CHAT_COPY.groupLinkTitle)} onClose={() => navigation.goBack()}>
      <Text textRole="footnote" className="px-2 text-foreground-muted">
        {chatCopy.groupLinkDetail(title, m)}
      </Text>
      {!manager ? (
        <Text textRole="footnote" className="pt-6 text-center text-foreground-muted">
          {m(CHAT_COPY.onlyManagersMakeLinks)}
        </Text>
      ) : !summary.canSend ? null : url === null ? (
        <View className="gap-4">
          <View className="gap-2">
            <Text textRole="footnote" className="px-2 font-t3-medium text-foreground-muted">
              {m(CHAT_COPY.linkExpiry)}
            </Text>
            <SegmentedControl
              options={CHAT_GROUP_LINK_EXPIRY_DAYS.map((value) => ({
                value,
                label: dayLabels[value],
              }))}
              selected={days}
              onSelect={setDays}
            />
          </View>
          <View className="gap-2">
            <Text textRole="footnote" className="px-2 font-t3-medium text-foreground-muted">
              {m(CHAT_COPY.linkUses)}
            </Text>
            <SegmentedControl
              options={CHAT_GROUP_LINK_USES.map((value) => ({
                value,
                label: chatCopy.usesOption(value, m),
              }))}
              selected={uses}
              onSelect={setUses}
            />
          </View>
          <Button
            tone="primary"
            fullWidth
            loading={creating}
            disabled={creating}
            label={m(creating ? CHAT_COPY.creatingLink : CHAT_COPY.makeLink)}
            onPress={() => void make()}
          />
        </View>
      ) : (
        <ListSection footer={m(CHAT_COPY.linkShownOnce)}>
          <View className="px-4 py-3">
            <Text selectable textRole="footnote" className="font-mono text-foreground">
              {url}
            </Text>
          </View>
          <ListActionRow
            icon="doc.on.doc"
            label={m(copied ? CHAT_COPY.linkCopied : CHAT_COPY.copyLink)}
            onPress={() => copy(url)}
          />
          <ListActionRow
            icon="square.and.arrow.up"
            label={m(CHAT_COPY.shareLink)}
            onPress={() => share(url)}
          />
          <ListActionRow icon="plus" label={m(CHAT_COPY.newLink)} onPress={() => setUrl(null)} />
        </ListSection>
      )}
      {manager ? (
        <ListSection
          title={m(CHAT_COPY.liveLinks)}
          footer={
            group.links.length > 0
              ? undefined
              : !group.loaded
                ? m(group.error._tag === "Some" ? CHAT_COPY.linkFailed : CHAT_COPY.loading)
                : m(CHAT_COPY.noLiveLinks)
          }
        >
          {group.links.map((link) => (
            <LiveLinkRow
              selfId={selfId}
              key={link.id}
              link={link}
              onRevoke={() =>
                void revokeGroupLink({ conversationId: summary.id, inviteId: link.id }).then(
                  reportChatResult,
                )
              }
            />
          ))}
        </ListSection>
      ) : null}
    </ChatSheet>
  );
}

/** `ChatGroupLink`: make a group invite link, and see and revoke the live ones. Managers only. */
export function ChatGroupLinkSheet(props: StaticScreenProps<{ readonly conversationId: string }>) {
  const m = useMessages();
  const navigation = useNavigation();
  const summary = useAtomValue(chat.conversationAtom(props.route.params.conversationId));
  if (summary === null || summary.kind !== "group") {
    return (
      <ChatSheet title={m(CHAT_COPY.groupLinkTitle)} onClose={() => navigation.goBack()}>
        <Text textRole="footnote" className="pt-6 text-center text-foreground-muted">
          {m(CHAT_COPY.conversationMissing)}
        </Text>
      </ChatSheet>
    );
  }
  return <GroupLink summary={summary} />;
}
