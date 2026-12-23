import {
  FwaiChatContactsToolInput,
  FwaiChatGroupToolInput,
  FwaiChatPreferencesToolInput,
  FwaiChatReadToolInput,
  FwaiChatSendToolInput,
  FwaiChatToolResult,
  FwaiClientActionError,
  FwaiEnvironmentToolError,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";

import * as FwaiClientActions from "../../../fwai/clientActions/FwaiClientActions.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

// fwai: the owner's messages and group chats, run by the client the owner's message came from as
// its signed-in account. Owner only: collaboratorGate refuses these, and group chat runs never
// get them (those reply with their own chat tools).

export const FWAI_CHAT_READ_TOOL = "fwai_chat_read";
export const FWAI_CHAT_SEND_TOOL = "fwai_chat_send";
export const FWAI_CHAT_GROUP_TOOL = "fwai_chat_group";
export const FWAI_CHAT_CONTACTS_TOOL = "fwai_chat_contacts";
export const FWAI_CHAT_PREFERENCES_TOOL = "fwai_chat_preferences";

const ACCOUNT =
  "Acts as the user's fwai chat account (not this thread), in the app they sent this message from.";

const options = {
  success: FwaiChatToolResult,
  failure: Schema.Union([FwaiClientActionError, FwaiEnvironmentToolError, OrchestratorMcpFailure]),
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    FwaiClientActions.FwaiClientActions,
  ],
};

const ChatReadTool = Tool.make(FWAI_CHAT_READ_TOOL, {
  ...options,
  description: `${ACCOUNT} conversations (\`hidden\` for hidden ones). conversation: one with members, and a group's links and waiting invitations. messages: oldest first (\`limit\`, \`before\` seq for older). search: \`q\` in one (\`conversationId\`) or all, \`cursor\` for more. contacts: external contacts and blocked people (colleagues: \`fwai_gateway\` \`colleagues\`). pending: friend requests both ways and group invitations waiting for the user.`,
  parameters: FwaiChatReadToolInput,
})
  .annotate(Tool.Title, "Read messages")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const ChatSendTool = Tool.make(FWAI_CHAT_SEND_TOOL, {
  ...options,
  description: `${ACCOUNT} Others see what it sends as written by the user. open_dm: the direct chat with \`userId\`. send: \`body\` (\`replyToSeq\`, \`mentions\` {kind,id}). edit: \`seq\`, \`body\`. recall: take back \`seq\`. mark_read: up to \`seq\` (latest when absent). mute / unmute: push notifications. hide / unhide: the list entry. clear: delete what was said so far on the user's side only. Cannot send images or files.`,
  parameters: FwaiChatSendToolInput,
})
  .annotate(Tool.Title, "Send messages")
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true);

const ChatGroupTool = Tool.make(FWAI_CHAT_GROUP_TOOL, {
  ...options,
  description: `${ACCOUNT} Groups the user is in. create: \`title\`. rename. invite: \`userIds\` (they confirm); uninvite: \`invitationId\`. link: a join link (\`days\` 1/7/30, \`uses\` 1/10/100); links; revoke_link: \`inviteId\`. join: a link's \`token\` or URL. accept / decline: an invitation's \`invitationId\`. role: \`userId\` admin or member. remove: \`userId\`. leave. transfer: ownership to \`userId\`. dissolve.`,
  parameters: FwaiChatGroupToolInput,
})
  .annotate(Tool.Title, "Group chats")
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true);

const ChatContactsTool = Tool.make(FWAI_CHAT_CONTACTS_TOOL, {
  ...options,
  description: `${ACCOUNT} add: a friend request to \`query\` (exact username or email). accept / ignore / block_request (ignore and block its sender): a received \`requestId\`; withdraw: a sent one. link: an add-contact link to share; accept_link: someone's link or \`token\`. delete: contact \`userId\`. block / unblock: \`userId\`. Colleagues come from \`fwai_gateway\` \`colleagues\`, not here.`,
  parameters: FwaiChatContactsToolInput,
})
  .annotate(Tool.Title, "Chat contacts")
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true);

const ChatPreferencesTool = Tool.make(FWAI_CHAT_PREFERENCES_TOOL, {
  ...options,
  description: `${ACCOUNT} read. update: \`enabled\` (messages on or off on every device of the account) \`discoverable\`, \`pushPreview\` (notifications show the text). clear_local_history: delete the chat history kept on that app's device only; messages older than 7 days may exist nowhere else.`,
  parameters: FwaiChatPreferencesToolInput,
})
  .annotate(Tool.Title, "Chat preferences")
  .annotate(Tool.Destructive, true);

export const FwaiChatAccountToolkit = Toolkit.make(
  ChatReadTool,
  ChatSendTool,
  ChatGroupTool,
  ChatContactsTool,
  ChatPreferencesTool,
);
