import { useAtomValue } from "@effect/atom-react";

import { useFwaiChatTabBadge } from "../chat/useFwaiChatCompose";
import { useFwaiFocusBadge } from "../focus/focusState";
import { inboxBadgeAtom } from "./inboxState";

/** fwai: the tab bar's badges, by tab: unread messages, what the Inbox holds, what needs Focus. */
export function useFwaiTabBadges(): Readonly<Record<string, string>> {
  const messages = useFwaiChatTabBadge();
  const inbox = useAtomValue(inboxBadgeAtom);
  const focus = useFwaiFocusBadge();
  return {
    ...(focus === undefined ? {} : { focus }),
    ...(messages === undefined ? {} : { messages }),
    ...(inbox === undefined ? {} : { inbox }),
  };
}
