import type { GT } from "gt-react-native";

import type { CommandPaletteItem } from "../features/keyboard/commandPaletteItems";

/** The command palette's messages entries, only while messages and group chats are on. */
export function fwaiChatPaletteItems(input: {
  readonly gt: GT;
  readonly chatEnabled: boolean;
  readonly selectTab: (tab: "messages") => void;
  readonly navigate: (screen: "ChatSearch" | "ChatAddContact") => void;
}): CommandPaletteItem[] {
  const { gt } = input;
  if (!input.chatEnabled) return [];
  return [
    {
      key: "messages",
      kind: "action",
      title: gt`Open messages`,
      searchTerms: ["messages", "chat", "group", "direct", "contacts", "conversations"],
      run: () => input.selectTab("messages"),
    },
    {
      key: "searchMessages",
      kind: "action",
      title: gt({ context: "button or field, search chat messages" })`Search messages`,
      searchTerms: ["search", "find", "messages", "chat", "conversations"],
      run: () => input.navigate("ChatSearch"),
    },
    {
      key: "addContact",
      kind: "action",
      title: gt({
        context: "button, ask someone by username or email to be a contact",
      })`Add contact`,
      searchTerms: ["add", "contact", "friend", "username", "email", "request"],
      run: () => input.navigate("ChatAddContact"),
    },
  ];
}
