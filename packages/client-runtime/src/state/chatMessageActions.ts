import {
  CHAT_MESSAGE_EDIT_WINDOW_SECONDS,
  CHAT_MESSAGE_RECALL_WINDOW_SECONDS,
  type ChatConversationSummary,
  type ChatMessage,
  type ChatMessageRecall,
} from "@t3tools/contracts";
import { mFallback, msg } from "gt-i18n";
import type { M } from "gt-i18n";

/** Copy for editing and taking back messages, the same on every client. */
export const CHAT_MESSAGE_ACTION_COPY = {
  messageActions: msg({ context: "button, menu of actions on a chat message" })`Message actions`,
  copy: msg({ context: "menu item, copy a chat message's text" })`Copy`,
  edit: msg({ context: "menu item, change a chat message you sent" })`Edit`,
  recall: msg({ context: "menu item, take back a chat message you just sent" })`Recall`,
  delete: msg({ context: "menu item, a group admin removes a chat message" })`Delete`,
  edited: msg({ context: "label on a chat message changed after sending" })`(edited)`,
  editingMessage: msg({ context: "banner over the composer" })`Editing message`,
  cancelEdit: msg({ context: "button, stop editing a chat message" })`Cancel editing`,
  saveEdit: msg({ context: "button, save an edited chat message" })`Save`,
  deleteConfirmTitle: msg("Delete this message?"),
  deleteConfirmDetail: msg("It is removed for everyone in the group, AIs included."),
};

export interface ChatMessageActions {
  /** The author's own message, within the edit window. */
  readonly edit: boolean;
  /** The author's own message, within the recall window. */
  readonly recall: boolean;
  /** A group owner or admin, or an AI's owner for its replies, removing a message at any time. */
  readonly delete: boolean;
}

const NONE: ChatMessageActions = { edit: false, recall: false, delete: false };

type Role = "owner" | "admin" | "member";
const manages = (role: Role | undefined) => role === "owner" || role === "admin";

/**
 * What the menu on a message offers. The relay decides again; this only keeps the menu from
 * offering what it would refuse. A sender past the recall window who runs the group deletes
 * instead. An admin deletes members' messages and AI replies; the owner anyone's; an AI's owner
 * its replies, the AI removed from the group or not.
 */
export function chatMessageActions(input: {
  readonly message: Pick<ChatMessage, "authorKind" | "authorId" | "createdAt" | "recalled"> & {
    readonly seq?: number | undefined;
  };
  readonly summary: Pick<ChatConversationSummary, "kind" | "canSend" | "members"> & {
    readonly retainedFrom?: number | undefined;
  };
  readonly selfUserId: string | null;
  readonly nowMs: number;
  /** The owner of the AI that wrote it, for an AI reply; from the group's AIs, removed included. */
  readonly botOwnerId?: string | null;
}): ChatMessageActions {
  const { message, summary, selfUserId } = input;
  if (selfUserId === null || !summary.canSend) return NONE;
  if (message.recalled !== undefined || message.authorKind === "system") return NONE;
  const own = message.authorKind === "user" && message.authorId === selfUserId;
  const ageMs = input.nowMs - Date.parse(message.createdAt);
  const recall = own && ageMs <= CHAT_MESSAGE_RECALL_WINDOW_SECONDS * 1000;
  const edit = own && ageMs <= CHAT_MESSAGE_EDIT_WINDOW_SECONDS * 1000;
  if (summary.kind !== "group" || recall) return { edit, recall, delete: false };
  // fwai: the relay no longer keeps it, so it can delete it for no one (it answers unavailable).
  const kept =
    message.seq === undefined ||
    summary.retainedFrom === undefined ||
    message.seq >= summary.retainedFrom;
  if (!kept) return { edit, recall, delete: false };
  const role = summary.members.find((member) => member.userId === selfUserId)?.role;
  const ownsBot = message.authorKind === "bot" && input.botOwnerId === selfUserId;
  if (!manages(role)) return { edit, recall, delete: ownsBot };
  const authorRole = summary.members.find((member) => member.userId === message.authorId)?.role;
  const remove =
    message.authorKind === "bot" ||
    own ||
    role === "owner" ||
    authorRole === undefined ||
    authorRole === "member";
  return { edit, recall, delete: remove };
}

/** The line a taken-back message leaves: "You recalled a message", "Ann deleted a message". */
export function chatRecallText(
  recalled: ChatMessageRecall,
  authorId: string,
  selfUserId: string | null,
  resolve: M = mFallback,
): string {
  const byAuthor = recalled.userId === authorId;
  if (recalled.userId === selfUserId) {
    return byAuthor
      ? resolve(msg("You recalled a message"))
      : resolve(msg("You deleted a message"));
  }
  const name = recalled.username ?? resolve(msg("Someone"));
  return byAuthor
    ? resolve(msg`${{ name }} recalled a message`)
    : resolve(msg`${{ name }} deleted a message`);
}
