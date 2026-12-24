// fwai: a group's cap on its AIs' group side (`chat.bots.cap`, the permissions design §1, §5), as
// web and mobile both show and edit it. The relay checks it; this only reads its group state.
import {
  CHAT_BOT_CAPPABLE_PERMISSIONS,
  type ChatBotGroupCap,
  chatBotGroupCapAllows,
  type ChatGroupPermission,
  normalizeChatBotGroupCap,
} from "@t3tools/contracts";
import { msg } from "gt-i18n";

import { chatGroupAllows, type ChatGroupAccess } from "./chatGroups.ts";

export const CHAT_BOT_CAP_COPY = {
  title: msg({
    context: "section and dialog title, the most any AI may do in a group chat",
  })`AI limits`,
  detail: msg(
    "The most any AI may do in this group, whatever its owner allows. Turning one off takes it from every AI at once; turning it back on gives back what each owner allowed.",
  ),
  none: msg({ context: "status, a group chat sets no limits on its AIs" })`No limits`,
  limited: (count: number) =>
    msg({
      context: "status, how many AI permissions a group chat turns off",
    })`${{ count }} turned off`,
  edit: msg({ context: "button, change a group chat's limits on its AIs" })`Edit`,
  view: msg({ context: "button, look at a group chat's limits on its AIs" })`View`,
  save: msg({ context: "button" })`Save`,
  close: msg({ context: "button, close a dialog" })`Close`,
  readOnly: msg("Only the group's owner and admins can change these limits."),
} as const;

/** In the order the cap editor lists them. */
export const CHAT_BOT_CAP_PERMISSIONS = CHAT_BOT_CAPPABLE_PERMISSIONS;

/** Whether the caller may change the cap: the relay's `chat.bots.cap`. */
export const chatCanSetBotCap = (access: ChatGroupAccess): boolean =>
  chatGroupAllows(access, "chat.bots.cap");

/** What the cap still lets the group's AIs do, for the editor's switches. */
export const chatBotCapAllowed = (cap: ChatBotGroupCap): ReadonlySet<ChatGroupPermission> =>
  new Set(CHAT_BOT_CAP_PERMISSIONS.filter((permission) => chatBotGroupCapAllows(cap, permission)));

/** The cap the editor's switches come to: null when they hold nothing back. */
export const chatBotCapFrom = (allowed: ReadonlySet<ChatGroupPermission>): ChatBotGroupCap =>
  normalizeChatBotGroupCap(
    CHAT_BOT_CAP_PERMISSIONS.filter((permission) => allowed.has(permission)),
  );

/** How many permissions the cap turns off. */
export const chatBotCapOffCount = (cap: ChatBotGroupCap): number =>
  CHAT_BOT_CAP_PERMISSIONS.length - chatBotCapAllowed(cap).size;
