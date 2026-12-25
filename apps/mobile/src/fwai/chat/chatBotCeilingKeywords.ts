import { CHAT_BOT_CEILING_COPY } from "@t3tools/client-runtime/state/chat";
import { msg } from "gt-react-native";

/** What finds the group AI ceilings in Settings → Chat. */
export const FWAI_CHAT_BOT_CEILING_KEYWORDS = [
  CHAT_BOT_CEILING_COPY.title,
  msg({ context: "settings search keyword" })`group AI`,
  msg({ context: "settings search keyword" })`ceiling`,
];
