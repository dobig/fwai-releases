import { useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import { CHAT_COPY } from "@t3tools/client-runtime/state/chat";
import { useMessages } from "gt-react-native";

import {
  useWorkspaceTabControls,
  useWorkspaceTabsSelector,
} from "../../features/layout/workspace/WorkspaceTabsContext";
import { chat } from "../../state/chat";

/** fwai: on the Messages tab the compose button starts a new message, from the contacts list. */
export function useFwaiChatCompose() {
  const m = useMessages();
  const navigation = useNavigation();
  const workspace = useWorkspaceTabControls();
  const messagesSelected = useWorkspaceTabsSelector((state) => state.selectedTab === "messages");
  const enabled = useAtomValue(chat.enabledAtom);
  if (!enabled || !workspace || workspace.settingsOpen || messagesSelected !== true) return null;
  return {
    label: m(CHAT_COPY.newMessage),
    onPress: () => navigation.navigate("ChatContacts"),
  } as const;
}

/** fwai: the Messages tab's badge, its unread count. */
export function useFwaiChatTabBadge(): string | undefined {
  const unread = useAtomValue(chat.unreadCountAtom);
  return unread > 0 ? (unread > 99 ? "99+" : String(unread)) : undefined;
}
