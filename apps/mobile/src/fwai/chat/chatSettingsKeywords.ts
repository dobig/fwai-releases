import { CHAT_CONTACT_REQUEST_COPY, CHAT_COPY } from "@t3tools/client-runtime/state/chat";
import { msg } from "gt-react-native";

/** What finds the messages rows in Settings → General: the switch and who may find you. */
export const FWAI_CHAT_SETTINGS_KEYWORDS = [
  CHAT_COPY.switchTitle,
  CHAT_CONTACT_REQUEST_COPY.discoverableTitle,
  msg({ context: "settings search keyword" })`discoverable`,
];
