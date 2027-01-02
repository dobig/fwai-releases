import type {
  ChatBot,
  ChatBotGrant,
  FwaiPermissionId,
  ChatBotGroupCap,
  ChatBotPolicy,
  ChatConversationKind,
  ChatConversationSummary,
  ChatInvitationOutcome,
  ChatMemberRole,
  ChatMention,
  ChatAttachmentPreview,
  ChatMessageAttachment,
  ChatMessagePreview,
  ChatParticipant,
  ChatReadonlyReason,
  ChatSystemEvent,
  RelayChatPreferencesUpdate,
  RelayChatBotPermissionDecisionRequest,
} from "@t3tools/contracts";
import {
  chatAttachmentMaxBytes,
  chatAttachmentNameAllowed,
  chatAttachmentNameIsVideo,
  type FwaiGroupAiPolicyChange,
  mergedChatBotPolicy,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, Atom } from "effect/reactivity";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

import * as RelayChat from "../relay/chat.ts";
import * as RelayChatConversations from "../relay/chatConversations.ts";
import type { OrganizationLoadState, OrganizationStore } from "../sharing/organizationDirectory.ts";
import { chatRecallText } from "./chatMessageActions.ts";
import { createRuntimeCommand } from "./runtime.ts";

export * as RelayChat from "../relay/chat.ts";
export * as RelayChatConversations from "../relay/chatConversations.ts";
export * as FwaiChatStore from "../relay/fwaiChatStore.ts";
export * as FwaiChatOutbox from "../relay/fwaiChatOutbox.ts";
export * as FwaiClientSync from "../relay/fwaiSync/clientSyncService.ts";
export * from "./chatBots.ts";
export * from "./fwaiChatBotPickers.ts";
export * from "./chatContactRequests.ts";
export { createFwaiChatBotsStateAtoms } from "./fwaiChatBotCommands.ts";
export * from "./fwaiChatBotGrantEditor.ts";
export * from "./fwaiChatBotPermissionPicker.ts";
export * from "./fwaiChatAttachmentLinks.ts";
export * from "./fwaiChatBotCap.ts";
export * from "./fwaiChatClientAction.ts";
export * from "./fwaiChatDrafts.ts";
export * from "./fwaiChatActionEnd.ts";
export * from "./fwaiChatReplyTap.ts";
export * from "./fwaiChatReplyMention.ts";
export * from "./fwaiChatScheduleRuns.ts";
export * from "./fwaiGroupBotThreads.ts";
export * from "./chatGroups.ts";
export * from "./chatMarkdown.ts";
export * from "./chatMentions.ts";
export * from "./chatMessageActions.ts";
export * from "./chatRuns.ts";
export * from "./chatSearch.ts";

/** Copy every client shows for messages and group chats, so the three say the same. */
export const CHAT_COPY = {
  switchTitle: msg("Messages and group chats"),
  pushPreviewTitle: msg("Show message text in notifications"),
  mute: msg({
    context: "toggle, stop push notifications for one conversation",
  })`Mute notifications`,
  muted: msg({ context: "label, this conversation sends no push notifications" })`Muted`,
  switchDescription: msg("Applies on all your devices."),
  deleteLocalHistory: msg("Delete chat history on this device"),
  deleteLocalHistoryDetail: msg(
    "Only this device's copy is deleted. Messages older than 7 days may exist only on this device and can't be recovered.",
  ),
  deleteLocalHistoryConfirm: msg({ context: "button, deletes this device's chat history" })`Delete`,
  deleteLocalHistoryFailed: msg("Couldn't delete this device's chat history."),
  signOutTitle: msg("Sign out?"),
  signOutConfirm: msg({ context: "button" })`Sign out`,
  signOutAlsoDelete: msg("Also delete chat history on this device"),
  expiredBanner: msg(
    "Earlier messages have expired and aren't saved on this device. Your other devices may still have them.",
  ),
  fileExpired: msg("This file has expired. Your other devices may still have it."),
  closedElsewhere: msg("Reload to keep using this device's chat history."),
  messagesTab: msg({ context: "navigation tab or toggle, list of conversations" })`Messages`,
  threadsTab: msg({ context: "navigation toggle, list of agent threads" })`Threads`,
  emptyTitle: msg("No messages yet"),
  emptyDescription: msg("Conversations with colleagues and contacts will show here."),
  selectConversation: msg("Select a conversation"),
  inviteOffTitle: msg("Messages and group chats are off"),
  inviteOffDescription: msg(
    "This link opens a chat. Turn on messages and group chats to continue.",
  ),
  turnOn: msg("Turn on messages and group chats"),
  saveFailed: msg("Could not change messages and group chats."),
  openMessages: msg("Open messages"),
  inviteTitle: msg("Chat invite"),
  signInFirst: msg("Sign in to your fwai account to use messages and group chats."),
  turningOn: msg("Turning on…"),
  openInApp: msg("Open in app"),
  openInDesktopApp: msg("Open in desktop app"),
  contacts: msg({ context: "page title, people you can message" })`Contacts`,
  newMessage: msg({ context: "button, start a conversation" })`New message`,
  searchPeopleToMessage: msg({
    context: "search field placeholder, find someone to message",
  })`Search colleagues or contacts`,
  addContactByQuery: msg({
    context: "list item, opens adding a contact by username or email",
  })`Add a contact by username or email…`,
  directMessage: msg({ context: "kind of conversation, one to one" })`Direct message`,
  externalContact: msg({ context: "label, person outside your organization" })`External contact`,
  external: msg({ context: "short badge, person outside your organization" })`External`,
  colleague: msg({ context: "label, person in your organization" })`Colleague`,
  colleagues: msg({ context: "section title, people in your organization" })`Colleagues`,
  externalContacts: msg({ context: "section title" })`External contacts`,
  noExternalContacts: msg("No external contacts yet."),
  noColleagues: msg("You are not in an organization."),
  message: msg({ context: "button, send a message to this person" })`Message`,
  you: msg({ context: "the signed-in person, in a list of people" })`You`,
  youObject: msg({ context: "the signed-in person, as the object of a sentence" })`you`,
  unknownPerson: msg("Someone"),
  details: msg({ context: "button, conversation details panel" })`Details`,
  closeDetails: msg({ context: "button, close the conversation details panel" })`Close details`,
  composerPlaceholder: msg("Message"),
  attach: msg({ context: "button, add images or files to a chat message" })`Add images or files`,
  attachPhotos: msg({ context: "menu item, pick photos to send" })`Photos`,
  attachFiles: msg({ context: "menu item, pick files to send" })`Files`,
  removeAttachment: msg({ context: "button, take a file off an unsent message" })`Remove`,
  uploading: msg({ context: "label, a file is being uploaded" })`Uploading…`,
  uploadFailed: msg({ context: "label, a file could not be uploaded" })`Upload failed`,
  openAttachment: msg({ context: "button, open or download a chat file" })`Open`,
  attachmentGone: msg("This file is no longer available."),
  reply: msg({ context: "message action, answer this message" })`Reply`,
  cancelReply: msg("Cancel reply"),
  replyingTo: (name: string) => msg`Replying to ${{ name }}`,
  goToRepliedMessage: (name: string) => msg`Go to the message from ${{ name }}`,
  repliedMessageGone: msg("The original message is not available."),
  repliedEarlierMessage: msg("An earlier message"),
  tooManyAttachments: msg("A message carries up to 10 files."),
  send: msg({ context: "button, send a chat message" })`Send`,
  sending: msg("Sending…"),
  waitingToSend: msg({
    context: "status of a message kept on the device until it can be sent",
  })`Waiting to send`,
  notSent: msg("Not sent"),
  discardMaybeSentTitle: msg("Delete this message?"),
  discardMaybeSentDetail: msg("It may have been sent already."),
  hideConversation: msg({
    context: "menu item, take a conversation off the list until a new message arrives",
  })`Hide`,
  deleteConversation: msg({
    context: "menu item, delete a conversation's messages on your side only",
  })`Delete`,
  deleteConversationConfirmTitle: msg("Delete this conversation?"),
  deleteConversationConfirmDetail: msg(
    "Only your copy of the messages is deleted. You stay in the group, and nobody else is affected.",
  ),
  conversationActions: msg({
    context: "button, menu of actions on a conversation in the list",
  })`Conversation actions`,
  hiddenConversations: msg({
    context: "button and title, conversations you hid",
  })`Hidden conversations`,
  noHiddenConversations: msg("No hidden conversations."),
  hiddenConversationsFailed: msg("Could not load hidden conversations."),
  unhideConversation: msg({
    context: "button, put a hidden conversation back on the list",
  })`Show in list`,
  retry: msg({ context: "button, send a failed message again" })`Retry`,
  discard: msg({ context: "button, drop an unsent message" })`Delete`,
  loadEarlier: msg("Load earlier messages"),
  loading: msg("Loading…"),
  loadFailed: msg("Could not load messages."),
  colleaguesFailed: msg("Could not load colleagues."),
  conversationsFailed: msg("Could not load conversations."),
  contactsFailed: msg("Could not load contacts."),
  tryAgain: msg({ context: "button, read again after a failure" })`Try again`,
  noMessagesInConversation: msg("No messages yet. Say hello."),
  conversationMissing: msg("This conversation is not available."),
  block: msg({ context: "button, stop messages from a person" })`Block`,
  unblock: msg({ context: "button" })`Unblock`,
  blocked: msg({ context: "label, you blocked this person" })`Blocked`,
  blockConfirmTitle: msg("Block this person?"),
  blockConfirmDetail: msg(
    "They can no longer message you, and you cannot message them until you unblock them. They are not told.",
  ),
  removeContact: msg({ context: "button, remove an external contact" })`Delete contact`,
  removeContactConfirmTitle: msg("Delete this contact?"),
  removeContactConfirmDetail: msg(
    "Your conversation stays but turns read-only. Add each other again with a new link to keep talking.",
  ),
  cancel: msg({ context: "button" })`Cancel`,
  actionFailed: msg("Could not do that. Try again."),
  copyAddContactLink: msg({
    context: "button, make and copy a link that adds you as a contact",
  })`Copy add-contact link`,
  addContactLinkTitle: msg("Add-contact link"),
  addContactLinkDetail: msg(
    "Send this link to someone outside your organization. It works once and expires in 7 days.",
  ),
  copyLink: msg({ context: "button" })`Copy link`,
  linkCopied: msg("Link copied"),
  shareLink: msg({ context: "button, open the share sheet" })`Share`,
  creatingLink: msg("Making a link…"),
  linkFailed: msg("Could not make a link."),
  done: msg({ context: "button, close a dialog" })`Done`,
  addContactTitle: msg("Add contact"),
  accept: msg({ context: "button, accept an add-contact link" })`Add contact`,
  accepted: msg("You are now contacts."),
  alreadyContact: msg("You are already contacts."),
  ownLink: msg("This is your own link. Send it to someone else."),
  newGroup: msg({ context: "button, start a group chat" })`New group`,
  newGroupDetail: msg("Name it, then invite people"),
  groupName: msg({ context: "field label" })`Group name`,
  createGroup: msg({ context: "button" })`Create group`,
  creatingGroup: msg("Creating…"),
  group: msg({ context: "kind of conversation" })`Group`,
  groupInfo: msg({ context: "page or panel title, details of a group chat" })`Group info`,
  members: msg({ context: "section title, people in a group" })`Members`,
  owner: msg({ context: "role in a group chat" })`Owner`,
  admin: msg({ context: "role in a group chat" })`Admin`,
  member: msg({ context: "role in a group chat" })`Member`,
  memberActions: msg({ context: "button, menu of actions on a group member" })`Member actions`,
  makeAdmin: msg({ context: "menu item" })`Make admin`,
  makeMember: msg({ context: "menu item, take admin rights away" })`Remove as admin`,
  makeOwner: msg({ context: "menu item, hand the group to this person" })`Make owner`,
  removeFromGroup: msg({ context: "menu item" })`Remove from group`,
  rename: msg({ context: "button, rename a group" })`Rename`,
  renameGroupTitle: msg("Rename group"),
  save: msg({ context: "button" })`Save`,
  inviteContacts: msg({ context: "button, invite people into a group" })`Invite contacts`,
  inviteLink: msg({ context: "button, a link that lets people join a group" })`Invite link`,
  leaveGroup: msg({ context: "button" })`Leave group`,
  dissolveGroup: msg({ context: "button, end a group for everyone" })`Dissolve group`,
  leaveConfirmTitle: msg("Leave this group?"),
  leaveConfirmDetail: msg(
    "You keep the messages up to now but get no new ones. Come back only with a new invitation.",
  ),
  dissolveConfirmTitle: msg("Dissolve this group?"),
  dissolveConfirmDetail: msg(
    "Nobody can send messages in it again. Everyone keeps the messages up to now. To leave and keep the group, make someone else the owner first.",
  ),
  removeMemberConfirmTitle: msg("Remove this person from the group?"),
  removeMemberConfirmDetail: msg(
    "They keep the messages up to now and come back only with a new invitation.",
  ),
  transferConfirmTitle: msg("Make this person the owner?"),
  transferConfirmDetail: msg("You become an admin. Only the new owner can dissolve the group."),
  ownerLeaveHint: msg("Make someone else the owner first, or dissolve the group."),
  waitingToAccept: msg({ context: "an invited person has not answered yet" })`Waiting to accept`,
  revoke: msg({ context: "button, take back an invitation or link" })`Revoke`,
  groupLinkTitle: msg("Invite link"),
  linkExpiry: msg({ context: "field label, how long a link works" })`Expires after`,
  linkUses: msg({ context: "field label, how many people can use a link" })`Uses`,
  oneDay: msg("1 day"),
  sevenDays: msg("7 days"),
  thirtyDays: msg("30 days"),
  makeLink: msg({ context: "button" })`Make link`,
  newLink: msg({ context: "button, make another link" })`New link`,
  liveLinks: msg({ context: "section title, links that still work" })`Live links`,
  noLiveLinks: msg("No live links."),
  linkShownOnce: msg("Copy it now: the link is shown only once."),
  onlyManagersMakeLinks: msg("Only the group's owner and admins can make invite links."),
  inviteContactsTitle: msg("Invite contacts"),
  notOnFwai: msg("Has not used fwai yet"),
  alreadyInGroup: msg({ context: "label, this person is already in the group" })`In the group`,
  noOneToInvite: msg("Everyone you can invite is here already."),
  groupInvitation: msg({ context: "card title, an invitation to join a group" })`Group invitation`,
  join: msg({ context: "button, join a group" })`Join`,
  view: msg({ context: "button, look at an invitation" })`View`,
  ignore: msg({ context: "button, ignore an invitation" })`Ignore`,
  joinGroup: msg({ context: "button" })`Join group`,
  joinGroupTitle: msg("Join group"),
  joinedNote: msg("You will only see messages sent after you join."),
  externalMembersNote: msg("Some members are outside your organization."),
  alreadyInThisGroup: msg("You are already in this group."),
  openGroup: msg({ context: "button" })`Open group`,
  removedNeedsInvitation: msg(
    "You were removed from this group. Only a new invitation lets you back in.",
  ),
  invitationGone: msg("This invitation is no longer available."),
  mention: msg({ context: "button, mention someone in a message" })`Mention`,
  groupComposerPlaceholder: msg("Message, @ to mention"),
  noOneToMention: msg("No one to mention."),
  searchPeople: msg({ context: "search field placeholder, filter people by name" })`Search people`,
  clearSearch: msg({ context: "button, clear a search field" })`Clear search`,
  showAllMembers: msg({ context: "button, expand a long member list" })`Show all`,
  showFewerMembers: msg({ context: "button, collapse a long member list" })`Show fewer`,
};

/** "Group · 3 members" style counts and other copy that carries a value. */
export const chatCopy = {
  messageTo: (name: string, resolve: M = mSource) =>
    resolve(msg({ context: "composer placeholder in a direct conversation" })`Message ${{ name }}`),
  pendingCount: (count: number, resolve: M = mSource) =>
    resolve(msg({ context: "section title, requests waiting for you" })`Waiting · ${{ count }}`),
  memberCount: (count: number, resolve: M = mSource) =>
    count === 1
      ? resolve(msg({ context: "number of people in a group" })`1 member`)
      : resolve(msg({ context: "number of people in a group" })`${{ count }} members`),
  linkExpires: (date: string, resolve: M = mSource) =>
    resolve(msg({ context: "when a link stops working" })`Expires ${{ date }}`),
  invitedBy: (inviter: string, resolve: M = mSource) => resolve(msg`${{ inviter }} invited you`),
  inviteCount: (count: number, resolve: M = mSource) =>
    count === 0
      ? resolve(msg({ context: "button, send group invitations" })`Invite`)
      : resolve(msg({ context: "button, send group invitations" })`Invite ${{ count }}`),
  invitedCount: (count: number, resolve: M = mSource) =>
    resolve(msg`Invited ${{ count }}. They join once they accept.`),
  inviteContactsDetail: (group: string, resolve: M = mSource) =>
    resolve(msg`They join ${{ group }} once they accept.`),
  groupLinkDetail: (group: string, resolve: M = mSource) =>
    resolve(
      msg`Anyone with the link can join ${{ group }}. They will not see messages from before they join.`,
    ),
  linkUsage: (used: number, max: number, resolve: M = mSource) =>
    resolve(msg({ context: "how many times a link was used" })`${{ used }} of ${{ max }} used`),
  ignoredInvitation: (inviter: string, resolve: M = mSource) =>
    resolve(msg`Invitation ignored. ${{ inviter }} is not told.`),
  usesOption: (count: number, resolve: M = mSource) =>
    count === 1
      ? resolve(msg({ context: "a link works for this many people" })`1 person`)
      : resolve(msg({ context: "a link works for this many people" })`${{ count }} people`),
};

/** Why one person could not be invited, for the outcomes other than `invited`. */
export function chatInvitationOutcomeText(
  outcome: ChatInvitationOutcome["outcome"],
  resolve: M = mSource,
): string | null {
  switch (outcome) {
    case "invited":
      return null;
    case "already_member":
      return resolve(CHAT_COPY.alreadyInGroup);
    case "unknown_account":
      return resolve(CHAT_COPY.notOnFwai);
    case "not_contact":
      return resolve(msg("Not a colleague or contact"));
    case "external_not_allowed":
      return resolve(msg("An organization does not allow groups with outside members"));
    case "blocked":
      return resolve(msg("Cannot be invited"));
    case "group_full":
      return resolve(msg("The group is full"));
  }
}

export function chatRoleText(role: ChatMemberRole, resolve: M = mSource): string {
  switch (role) {
    case "owner":
      return resolve(CHAT_COPY.owner);
    case "admin":
      return resolve(CHAT_COPY.admin);
    case "member":
      return resolve(CHAT_COPY.member);
  }
}

/** The viewer's organization as chat copy needs it: null outside one, undefined while unknown. */
export type ChatOwnOrganization =
  | { readonly name: string | null; readonly allowsExternal: boolean }
  | null
  | undefined;

/**
 * Who stops a conversation with people outside an organization, so the copy can say. `kind` is
 * unknown before a conversation exists (an invite link not yet read); only a `dm` names the other
 * side.
 */
export interface ChatExternalContext {
  readonly kind?: ChatConversationKind | undefined;
  readonly ownOrganization: ChatOwnOrganization;
}

/** `GET /v1/me/organization` read for chat copy. A gateway without the switch means "not allowed". */
export function chatOwnOrganization(state: OrganizationLoadState): ChatOwnOrganization {
  switch (state.status) {
    case "ready": {
      const organization = state.response.organization;
      if (organization === null) return null;
      return {
        name: organization.name.trim() || null,
        allowsExternal: organization.allow_external_sharing === true,
      };
    }
    case "none":
      return null;
    case "loading":
    case "failed":
      return undefined;
  }
}

function chatExternalNotAllowedText(context: ChatExternalContext | undefined, resolve: M): string {
  const own = context?.ownOrganization;
  if (own != null && !own.allowsExternal) {
    const name = own.name;
    return name === null
      ? resolve(
          msg(
            "Your organization does not allow chatting with people outside it. Ask an admin to turn this on.",
          ),
        )
      : resolve(
          msg`Your organization ${{ name }} does not allow chatting with people outside it. Ask an admin to turn this on.`,
        );
  }
  // Only a direct conversation has one other side; a group, or an unknown own switch, stays general.
  if (context?.kind === "dm" && own !== undefined) {
    return resolve(msg("Their organization does not allow chatting with people outside it."));
  }
  return resolve(msg("An organization here does not allow messages outside it."));
}

export function chatReadonlyText(
  reason: ChatReadonlyReason,
  resolve: M = mSource,
  context?: ChatExternalContext,
): string {
  switch (reason) {
    case "not_contact":
      return resolve(
        msg(
          "You are no longer colleagues or contacts. You can read this conversation but not reply.",
        ),
      );
    case "external_not_allowed":
      return chatExternalNotAllowedText(context, resolve);
    case "blocked":
      return resolve(msg("You blocked this person. Unblock them to send messages."));
    case "unavailable":
      return resolve(msg("This person cannot receive messages."));
    case "left":
      return resolve(msg("You left this group."));
    case "removed":
      return resolve(msg("You were removed from this group."));
    case "dissolved":
      return resolve(msg("This group was dissolved."));
  }
}

/**
 * `chatFailureText` for a refusal just received: an `external_not_allowed` first reads the
 * account's organization again, since its switch may have changed since it was cached.
 */
export async function chatFailureTextWithOrganization(
  failure: RelayChatConversations.ChatFailure,
  resolve: M,
  organization: OrganizationStore | null,
  kind?: ChatConversationKind,
): Promise<string> {
  if (failure !== "external_not_allowed" || organization === null) {
    return chatFailureText(failure, resolve, { kind, ownOrganization: undefined });
  }
  await organization.load({ force: true });
  return chatFailureText(failure, resolve, {
    kind,
    ownOrganization: chatOwnOrganization(organization.get()),
  });
}

/** What went wrong with a chat request, in the person's words. */
export function chatFailureText(
  failure: RelayChatConversations.ChatFailure,
  resolve: M = mSource,
  context?: ChatExternalContext,
): string {
  switch (failure) {
    case "not_contact":
    case "external_not_allowed":
    case "blocked":
    case "unavailable":
    case "left":
    case "removed":
    case "dissolved":
      return chatReadonlyText(failure, resolve, context);
    case "self":
      return resolve(msg("You cannot message yourself."));
    case "unknown_account":
      return resolve(msg("This person has not used fwai yet."));
    case "body_too_large":
      return resolve(msg("This message is too long."));
    case "too_many_bots":
      return resolve(msg("This message names more AIs than it may wake."));
    case "invite_unavailable":
      return resolve(msg("This link no longer works. Ask for a new one."));
    case "rate_limited":
      return resolve(msg("Too many requests. Try again in a minute."));
    case "offline":
      return resolve(msg("You are offline."));
    case "no_network":
      return resolve(msg("No network connection."));
    case "unknown":
      return resolve(msg("Result unknown"));
    case "not_found":
      return resolve(msg("This conversation is not available."));
    case "not_allowed":
      return resolve(msg("Your role in this group does not allow that."));
    case "not_grantable":
      return resolve(msg("An AI cannot be given one of these permissions."));
    case "unconfirmed_high_risk":
      return resolve(msg("Confirm each high-risk permission before granting it."));
    case "not_permitted":
      return resolve(msg("This AI may not do that in this group."));
    case "exceeds_group_cap":
      return resolve(
        msg(
          "This group does not let its AIs do that: a group admin must widen its AI limit first.",
        ),
      );
    case "not_ready":
      return resolve(msg("The AI has not replied under this request yet. Try again in a moment."));
    case "not_member":
      return resolve(msg("This person is not in the group."));
    case "group_full":
      return resolve(msg("This group is full."));
    case "owner_must_transfer":
      return resolve(CHAT_COPY.ownerLeaveHint);
    case "link_limit":
      return resolve(msg("This group has as many live links as it may. Revoke one first."));
    case "too_late":
      return resolve(msg("It is too late to change this message."));
    case "message_unavailable":
    case "not_own_message":
      return resolve(msg("This message can no longer be changed."));
    case "empty_message":
      return resolve(msg("Write a message or add a file."));
    case "attachment_unavailable":
      return resolve(msg("An attachment expired or was already sent. Add it again."));
    case "attachment_type":
      return resolve(
        msg(
          "This file type cannot be sent. Images, videos (MP4, MOV), PDF, Office documents and text files can.",
        ),
      );
    case "attachment_too_large":
      return resolve(
        msg(
          "This file is too large. Images up to 10 MB, videos up to 50 MB, other files up to 20 MB.",
        ),
      );
    case "attachment_limit":
      return resolve(msg("Too many files waiting to be sent. Send or remove some first."));
    case "search_too_broad":
      return resolve(msg("Too many messages match. Narrow your search."));
    case "invalid_reply":
    case "failed":
      return resolve(msg("Could not reach chat."));
    case "not_authorized":
    case "bot_inactive":
    case "bot_not_found":
      return resolve(msg("This AI is not available right now."));
    case "name_taken":
      return resolve(msg("Someone or an AI in this group already has this name."));
    case "thread_bound":
      return resolve(msg("This thread is already an AI in this group."));
    case "bot_limit":
      return resolve(msg("This group has as many AIs as it may."));
    case "no_tunnel":
      return resolve(msg("This AI's computer cannot be reached through fwai Connect."));
    case "delivery_closed":
      return resolve(msg("This AI request already finished."));
    case "history_limit":
    case "schedule_limit":
    case "add_limit":
      return resolve(msg("This AI has reached its limit."));
    case "schedules_off":
      return resolve(msg("Scheduled tasks are off for this AI."));
    case "schedule_passed":
      return resolve(msg("The run time has passed. Pick a time in the future."));
    case "limited":
      return resolve(msg("Too many AI requests in this group right now. Try again in a minute."));
  }
}

/** The other person in a direct conversation; undefined for groups. */
export function chatPeer(
  summary: Pick<ChatConversationSummary, "kind" | "members">,
  selfUserId: string | null,
): ChatParticipant | undefined {
  if (summary.kind !== "dm") return undefined;
  return summary.members.find((member) => member.userId !== selfUserId) ?? summary.members[0];
}

export function chatPersonName(username: string | null, resolve: M = mSource): string {
  return username ?? resolve(CHAT_COPY.unknownPerson);
}

/** A person as the reader sees them in a list: "You" for the reader, else their name. */
export function chatPersonLabel(
  person: { readonly userId: string; readonly username: string | null },
  selfUserId: string | null,
  resolve: M = mSource,
): string {
  return person.userId === selfUserId
    ? resolve(CHAT_COPY.you)
    : chatPersonName(person.username, resolve);
}

export function chatConversationTitle(
  summary: ChatConversationSummary,
  selfUserId: string | null,
  resolve: M = mSource,
): string {
  if (summary.kind === "group") return summary.title ?? resolve(msg("Group"));
  return chatPersonName(chatPeer(summary, selfUserId)?.username ?? null, resolve);
}

/**
 * A system message in the reader's language, naming the reader "You" / "you"; the relay's
 * `body` is only an English fallback.
 */
export function chatSystemText(
  event: ChatSystemEvent,
  selfUserId: string | null,
  resolve: M = mSource,
): string {
  const actor =
    event.actor.userId === selfUserId
      ? resolve(CHAT_COPY.you)
      : chatPersonName(event.actor.username, resolve);
  const targets = (event.targets ?? [])
    .map((person) =>
      person.userId === selfUserId
        ? resolve(CHAT_COPY.youObject)
        : chatPersonName(person.username, resolve),
    )
    .join(", ");
  switch (event.type) {
    case "created":
      return resolve(msg`${{ actor }} created the group`);
    case "joined":
      return event.via === "link"
        ? resolve(msg`${{ actor }} joined with a group link`)
        : resolve(msg`${{ actor }} joined`);
    case "left":
      return resolve(msg`${{ actor }} left`);
    case "removed":
      return resolve(msg`${{ actor }} removed ${{ targets }}`);
    case "renamed":
      return resolve(msg`${{ actor }} renamed the group to ${{ title: event.title ?? "" }}`);
    case "invited":
      return resolve(msg`${{ actor }} invited ${{ targets }}`);
    case "role_changed":
      return event.role === "admin"
        ? resolve(msg`${{ actor }} made ${{ targets }} an admin`)
        : resolve(msg`${{ actor }} made ${{ targets }} a member`);
    case "transferred":
      return resolve(msg`${{ actor }} handed the group to ${{ targets }}`);
    case "dissolved":
      return resolve(msg`${{ actor }} dissolved the group`);
    case "bot_added":
      return event.addedBy !== undefined
        ? resolve(
            msg`The AI ${{ by: event.addedBy.name }} added the AI ${{ bot: event.bot?.name ?? "" }}`,
          )
        : resolve(msg`${{ actor }} added the AI ${{ bot: event.bot?.name ?? "" }}`);
    case "bot_removed":
      return resolve(msg`${{ actor }} removed the AI ${{ bot: event.bot?.name ?? "" }}`);
    case "chain_truncated":
      return resolve(msg("A chain of AI replies stopped at its limit."));
    case "schedule_fired":
      return resolve(msg`Scheduled task ${{ task: event.scheduleName ?? "" }} by ${{ actor }} ran`);
  }
}

/**
 * Why the relay would refuse a file before uploading it: its name is off the list or it is too
 * large. The relay still checks the bytes.
 */
export function chatAttachmentRefusal(
  name: string,
  sizeBytes: number,
): "attachment_type" | "attachment_too_large" | null {
  if (!chatAttachmentNameAllowed(name)) return "attachment_type";
  return sizeBytes > chatAttachmentMaxBytes(name) ? "attachment_too_large" : null;
}

/** A file size for people: "820 KB", "3.4 MB". */
export function chatFileSizeText(sizeBytes: number): string {
  if (sizeBytes < 1024) return `${sizeBytes} B`;
  if (sizeBytes < 1024 * 1024) return `${Math.max(1, Math.round(sizeBytes / 1024))} KB`;
  return `${(sizeBytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** One line of a message as a reply to it shows it: its text, else what it carries. */
export function chatReplyPreviewText(
  message: {
    readonly body: string;
    readonly attachments?: ReadonlyArray<ChatAttachmentPreview> | undefined;
  },
  resolve: M = mSource,
): string {
  const text = message.body.replace(/\s+/g, " ").trim();
  return text !== "" ? text : chatAttachmentsPreviewText(message.attachments ?? [], resolve);
}

/** What a message without text carries, for a list line: "[Image]", "[Video]", "[File] notes.md". */
export function chatAttachmentsPreviewText(
  attachments: ReadonlyArray<ChatAttachmentPreview>,
  resolve: M = mSource,
): string {
  const [first] = attachments;
  if (first === undefined) return "";
  if (attachments.length > 1) {
    const count = attachments.length;
    return resolve(msg`[${{ count }} files]`);
  }
  if (first.kind === "image") return resolve(msg("[Image]"));
  return chatAttachmentNameIsVideo(first.name)
    ? resolve(msg("[Video]"))
    : resolve(msg`[File] ${{ name: first.name }}`);
}

/** The list line under a conversation's title: its latest message, prefixed in groups. */
export function chatPreviewText(
  summary: Pick<ChatConversationSummary, "kind" | "lastMessage">,
  selfUserId: string | null,
  resolve: M = mSource,
): string {
  const last: ChatMessagePreview | null = summary.lastMessage;
  if (last === null) return "";
  if (last.system !== undefined) return chatSystemText(last.system, selfUserId, resolve);
  if (last.recalled !== undefined) {
    return chatRecallText(last.recalled, last.authorId, selfUserId, resolve);
  }
  const typed = last.text.replace(/\s+/g, " ").trim();
  const text = typed !== "" ? typed : chatAttachmentsPreviewText(last.attachments ?? [], resolve);
  if (last.authorKind === "user" && last.authorId === selfUserId) {
    return resolve(msg({ context: "conversation preview, your own message" })`You: ${{ text }}`);
  }
  if (summary.kind === "group") {
    const author = chatPersonName(last.authorUsername, resolve);
    return resolve(
      msg({ context: "conversation preview, someone's message" })`${{ author }}: ${{ text }}`,
    );
  }
  return text;
}

const EMPTY_CHAT_LOCAL_HISTORY: RelayChatConversations.ChatLocalHistoryState = {
  accountId: undefined,
  present: false,
  persistent: false,
  closedElsewhere: false,
  generation: 0,
};

/** The Settings row and the sign-out checkbox: the signed-in account's history is here. */
export function chatLocalHistoryShown(
  preferences: Pick<RelayChat.RelayChatPreferencesState, "signedIn" | "accountId">,
  local: RelayChatConversations.ChatLocalHistoryState,
): boolean {
  return preferences.signedIn && local.accountId === preferences.accountId && local.present;
}

interface BotPolicyUpdate {
  readonly conversationId: string;
  readonly bot: ChatBot;
  readonly change: FwaiGroupAiPolicyChange;
}

/** The messages switch, conversations and contacts; shared by web and mobile. */
export function createChatAtoms<R, E>(
  runtime: Atom.AtomRuntime<
    RelayChat.RelayChat | RelayChatConversations.RelayChatConversations | R,
    E
  >,
) {
  const preferencesAtom = runtime.atom(
    Stream.unwrap(
      RelayChat.RelayChat.pipe(
        Effect.map((service) => SubscriptionRef.changes(service.preferences)),
      ),
    ),
    { initialValue: RelayChat.EMPTY_RELAY_CHAT_PREFERENCES_STATE },
  );
  const preferencesValueAtom = Atom.make((get) =>
    Option.getOrElse(
      AsyncResult.value(get(preferencesAtom)),
      () => RelayChat.EMPTY_RELAY_CHAT_PREFERENCES_STATE,
    ),
  ).pipe(Atom.withLabel("chat-preferences"));
  /** The account signed in here; its client actions say it, so a chat send stays with it. */
  const accountIdAtom = Atom.make((get) => get(preferencesValueAtom).accountId).pipe(
    Atom.withLabel("chat-account-id"),
  );
  /** Whether any chat entry point shows; on unless the account turned it off. */
  const enabledAtom = Atom.make((get) => get(preferencesValueAtom).enabled).pipe(
    Atom.withLabel("chat-enabled"),
  );

  const conversations = RelayChatConversations.RelayChatConversations;
  const conversationsAtom = runtime
    .atom(
      Stream.unwrap(
        conversations.pipe(Effect.map((service) => SubscriptionRef.changes(service.conversations))),
      ),
      { initialValue: RelayChatConversations.EMPTY_CHAT_CONVERSATIONS_STATE },
    )
    .pipe(Atom.keepAlive);
  const conversationsValueAtom = Atom.make((get) =>
    Option.getOrElse(
      AsyncResult.value(get(conversationsAtom)),
      () => RelayChatConversations.EMPTY_CHAT_CONVERSATIONS_STATE,
    ),
  ).pipe(Atom.withLabel("chat-conversations"));
  const invitationsAtom = runtime
    .atom(
      Stream.unwrap(
        conversations.pipe(Effect.map((service) => SubscriptionRef.changes(service.invitations))),
      ),
      { initialValue: RelayChatConversations.EMPTY_CHAT_INVITATIONS_STATE },
    )
    .pipe(Atom.keepAlive);
  /** Group invitations waiting for the signed-in person. */
  const invitationsValueAtom = Atom.make((get) =>
    Option.getOrElse(
      AsyncResult.value(get(invitationsAtom)),
      () => RelayChatConversations.EMPTY_CHAT_INVITATIONS_STATE,
    ),
  ).pipe(Atom.withLabel("chat-invitations"));
  const contactRequestsAtom = runtime
    .atom(
      Stream.unwrap(
        conversations.pipe(
          Effect.map((service) => SubscriptionRef.changes(service.contactRequests)),
        ),
      ),
      { initialValue: RelayChatConversations.EMPTY_CHAT_CONTACT_REQUESTS_STATE },
    )
    .pipe(Atom.keepAlive);
  /** Contact requests waiting for the signed-in person, and theirs waiting for others. */
  const contactRequestsValueAtom = Atom.make((get) =>
    Option.getOrElse(
      AsyncResult.value(get(contactRequestsAtom)),
      () => RelayChatConversations.EMPTY_CHAT_CONTACT_REQUESTS_STATE,
    ),
  ).pipe(Atom.withLabel("chat-contact-requests"));
  /** Unread messages, waiting invitations and contact requests, for the toggle and the tab badge. */
  const unreadCountAtom = Atom.make((get) =>
    get(enabledAtom)
      ? get(conversationsValueAtom).conversations.reduce(
          (total, summary) => total + (summary.muted ? 0 : summary.unreadCount),
          0,
        ) +
        get(invitationsValueAtom).invitations.length +
        get(contactRequestsValueAtom).incoming.length
      : 0,
  ).pipe(Atom.withLabel("chat-unread-count"));
  const botsRevisionAtom = runtime
    .atom(
      Stream.unwrap(
        conversations.pipe(Effect.map((service) => SubscriptionRef.changes(service.botsRevision))),
      ),
      { initialValue: 0 },
    )
    .pipe(Atom.keepAlive);
  /**
   * Changes when the account's groups do (joined, left, dissolved), when one's latest message
   * adds or removes an AI, or when the relay pushes a change to a group's AIs: the cue to read the
   * owner's environments' group AIs again.
   */
  const groupBotsKeyAtom = Atom.make((get) =>
    [
      Option.getOrElse(AsyncResult.value(get(botsRevisionAtom)), () => 0),
      ...get(conversationsValueAtom).conversations.flatMap((summary) =>
        summary.kind !== "group"
          ? []
          : [
              `${summary.id}:${summary.state}:${summary.readonlyReason ?? ""}:${
                summary.lastMessage?.system?.type === "bot_added" ||
                summary.lastMessage?.system?.type === "bot_removed"
                  ? summary.lastMessage.seq
                  : ""
              }`,
            ],
      ),
    ].join("|"),
  ).pipe(Atom.withLabel("chat-group-bots-key"));
  const hiddenConversationsAtom = runtime
    .atom(
      Stream.unwrap(
        conversations.pipe(
          Effect.map((service) => SubscriptionRef.changes(service.hiddenConversations)),
        ),
      ),
      { initialValue: RelayChatConversations.EMPTY_CHAT_HIDDEN_CONVERSATIONS_STATE },
    )
    .pipe(Atom.keepAlive);
  const localHistoryAtom = runtime
    .atom(
      Stream.unwrap(
        conversations.pipe(Effect.map((service) => SubscriptionRef.changes(service.localHistory))),
      ),
      { initialValue: EMPTY_CHAT_LOCAL_HISTORY },
    )
    .pipe(Atom.keepAlive);
  /** Whether this device holds the signed-in account's history (Settings, sign-out). */
  const localHistoryValueAtom = Atom.make((get) =>
    Option.getOrElse(AsyncResult.value(get(localHistoryAtom)), () => EMPTY_CHAT_LOCAL_HISTORY),
  ).pipe(Atom.withLabel("chat-local-history"));
  /** Conversations the person hid; read when the hidden list opens. */
  const hiddenConversationsValueAtom = Atom.make((get) =>
    Option.getOrElse(
      AsyncResult.value(get(hiddenConversationsAtom)),
      () => RelayChatConversations.EMPTY_CHAT_HIDDEN_CONVERSATIONS_STATE,
    ),
  ).pipe(Atom.withLabel("chat-hidden-conversations"));
  const conversationAtom = Atom.family((conversationId: string) =>
    Atom.make(
      (get) =>
        get(conversationsValueAtom).conversations.find((item) => item.id === conversationId) ??
        get(hiddenConversationsValueAtom).conversations.find(
          (item) => item.id === conversationId,
        ) ??
        null,
    ),
  );
  const noTitles: ReadonlyArray<string | null> = [];
  /**
   * The titles of the groups whose ids `conversationIds` joins with newlines, null for one not
   * listed. The same array until one of those titles changes, so a mark naming its groups does not
   * render again for every message.
   */
  const groupTitlesAtom = Atom.family((conversationIds: string) => {
    const ids = conversationIds === "" ? [] : conversationIds.split("\n");
    let previous = noTitles;
    return Atom.make((get) => {
      const titles = ids.map((id) => get(conversationAtom(id))?.title ?? null);
      if (
        previous.length === titles.length &&
        previous.every((title, index) => title === titles[index])
      ) {
        return previous;
      }
      previous = titles;
      return previous;
    }).pipe(Atom.withLabel(`chat-group-titles:${conversationIds}`));
  });

  const contactsAtom = runtime.atom(
    Stream.unwrap(
      conversations.pipe(Effect.map((service) => SubscriptionRef.changes(service.contacts))),
    ),
    { initialValue: RelayChatConversations.EMPTY_CHAT_CONTACTS_STATE },
  );
  const contactsValueAtom = Atom.make((get) =>
    Option.getOrElse(
      AsyncResult.value(get(contactsAtom)),
      () => RelayChatConversations.EMPTY_CHAT_CONTACTS_STATE,
    ),
  ).pipe(Atom.withLabel("chat-contacts"));

  /**
   * Whether the engine's memory may be shown: messages on, and the history in line with the
   * signed-in account and not closed by another tab under it.
   */
  const memoryShownAtom = Atom.make((get) => {
    const preferences = get(preferencesValueAtom);
    const history = get(localHistoryValueAtom);
    return (
      preferences.enabled &&
      preferences.accountId !== undefined &&
      history.accountId === preferences.accountId &&
      !(history.closedElsewhere && history.persistent)
    );
  });

  /** Mounting a conversation's timeline loads it and keeps it current until unmounted. */
  const timelineAtom = Atom.family((conversationId: string) => {
    const source = runtime.atom(
      Stream.unwrap(conversations.pipe(Effect.map((service) => service.timeline(conversationId)))),
      { initialValue: RelayChatConversations.EMPTY_CHAT_TIMELINE_STATE },
    );
    return Atom.make((get) => {
      const timeline = Option.getOrElse(
        AsyncResult.value(get(source)),
        () => RelayChatConversations.EMPTY_CHAT_TIMELINE_STATE,
      );
      return get(memoryShownAtom) ? timeline : RelayChatConversations.EMPTY_CHAT_TIMELINE_STATE;
    });
  });

  /** Mounting a group's details loads its links and waiting invitations and keeps them current. */
  const groupAtom = Atom.family((conversationId: string) => {
    const source = runtime.atom(
      Stream.unwrap(conversations.pipe(Effect.map((service) => service.group(conversationId)))),
      { initialValue: RelayChatConversations.EMPTY_CHAT_GROUP_STATE },
    );
    return Atom.make((get) => {
      const group = Option.getOrElse(
        AsyncResult.value(get(source)),
        () => RelayChatConversations.EMPTY_CHAT_GROUP_STATE,
      );
      return get(memoryShownAtom) ? group : RelayChatConversations.EMPTY_CHAT_GROUP_STATE;
    });
  });

  const command = <I, A, Err>(
    label: string,
    execute: (
      service: RelayChatConversations.RelayChatConversations["Service"],
      input: I,
    ) => Effect.Effect<A, Err>,
  ) =>
    createRuntimeCommand(runtime, {
      label: `chat:${label}`,
      concurrency: { mode: "parallel" },
      execute: (input: I) =>
        conversations.pipe(Effect.flatMap((service) => execute(service, input))),
    });

  return {
    preferencesValueAtom,
    accountIdAtom,
    localHistoryValueAtom,
    enabledAtom,
    conversationsValueAtom,
    hiddenConversationsValueAtom,
    unreadCountAtom,
    conversationAtom,
    groupTitlesAtom,
    groupBotsKeyAtom,
    contactsValueAtom,
    timelineAtom,
    invitationsValueAtom,
    contactRequestsValueAtom,
    groupAtom,
    setEnabled: createRuntimeCommand(runtime, {
      label: "chat:set-enabled",
      concurrency: { mode: "serial", key: () => "preferences" },
      execute: (enabled: boolean) =>
        RelayChat.RelayChat.pipe(Effect.flatMap((service) => service.setEnabled(enabled))),
    }),
    /** Push preview and language; same queue as the switch, so writes land in order. */
    updatePreferences: createRuntimeCommand(runtime, {
      label: "chat:update-preferences",
      concurrency: { mode: "serial", key: () => "preferences" },
      execute: (update: RelayChatPreferencesUpdate) =>
        RelayChat.RelayChat.pipe(Effect.flatMap((service) => service.update(update))),
    }),
    send: command(
      "send",
      (
        service,
        input: {
          readonly conversationId: string;
          readonly body: string;
          readonly mentions?: ReadonlyArray<ChatMention>;
          readonly attachments?: ReadonlyArray<ChatMessageAttachment>;
          readonly replyToSeq?: number;
        },
      ) =>
        service.send(
          input.conversationId,
          input.body,
          input.mentions,
          input.attachments,
          input.replyToSeq,
        ),
    ),
    uploadAttachment: command(
      "upload-attachment",
      (
        service,
        input: {
          readonly conversationId: string;
          readonly name: string;
        } & (
          | { readonly bytes: Uint8Array }
          /** A Blob the platform holds (mobile's videos), sent without reading it into JS. */
          | { readonly body: Blob }
        ),
      ) =>
        service.uploadAttachment(
          input.conversationId,
          input.name,
          "body" in input ? input.body : input.bytes,
        ),
    ),
    attachmentLinks: command(
      "attachment-links",
      (
        service,
        input: {
          readonly conversationId: string;
          readonly ids: ReadonlyArray<string>;
          /** A player or a save asks for a link that lasts this long (plan §4.1). */
          readonly minRemainingMs?: number;
        },
      ) =>
        service.attachmentLinks(
          input.conversationId,
          input.ids,
          input.minRemainingMs === undefined ? undefined : { minRemainingMs: input.minRemainingMs },
        ),
    ),
    retry: command(
      "retry",
      (service, input: { readonly conversationId: string; readonly clientMessageId: string }) =>
        service.retry(input.conversationId, input.clientMessageId),
    ),
    discard: command(
      "discard",
      (service, input: { readonly conversationId: string; readonly clientMessageId: string }) =>
        service.discard(input.conversationId, input.clientMessageId),
    ),
    editMessage: command(
      "edit-message",
      (
        service,
        input: {
          readonly conversationId: string;
          readonly seq: number;
          readonly body: string;
          readonly mentions?: ReadonlyArray<ChatMention>;
        },
      ) => service.editMessage(input.conversationId, input.seq, input.body, input.mentions),
    ),
    deleteMessage: command(
      "delete-message",
      (service, input: { readonly conversationId: string; readonly seq: number }) =>
        service.deleteMessage(input.conversationId, input.seq),
    ),
    markRead: command(
      "mark-read",
      (service, input: { readonly conversationId: string; readonly seq: number }) =>
        service.markRead(input.conversationId, input.seq),
    ),
    loadOlder: command("load-older", (service, conversationId: string) =>
      service.loadOlder(conversationId),
    ),
    /** Message search: a page of hits, newest first. */
    search: command(
      "search",
      (
        service,
        input: { readonly q: string; readonly conversationId?: string; readonly cursor?: string },
      ) => service.search(input),
    ),
    jumpTo: command(
      "jump-to",
      (service, input: { readonly conversationId: string; readonly seq: number }) =>
        service.jumpTo(input.conversationId, input.seq),
    ),
    loadNewer: command("load-newer", (service, conversationId: string) =>
      service.loadNewer(conversationId),
    ),
    leaveAround: command("leave-around", (service, conversationId: string) =>
      service.leaveAround(conversationId),
    ),
    openDm: command("open-dm", (service, userId: string) => service.openDm(userId)),
    removeContact: command("remove-contact", (service, userId: string) =>
      service.removeContact(userId),
    ),
    block: command("block", (service, userId: string) => service.block(userId)),
    unblock: command("unblock", (service, userId: string) => service.unblock(userId)),
    createContactInvite: command(
      "create-contact-invite",
      (service, _: void) => service.createContactInvite,
    ),
    previewInvite: command("preview-invite", (service, token: string) =>
      service.previewInvite(token),
    ),
    acceptInvite: command("accept-invite", (service, token: string) => service.acceptInvite(token)),
    refresh: command("refresh", (service, _: void) => service.refresh),
    createGroup: command("create-group", (service, title: string) => service.createGroup(title)),
    loadHidden: command("load-hidden", (service, _: void) => service.loadHidden),
    /** Deletes this device's history; with `signOut`, signs out after (plan §2.4). */
    deleteLocalHistory: command(
      "delete-local-history",
      (
        service,
        input: {
          readonly signOut?: Effect.Effect<void, RelayChatConversations.ChatSignOutError>;
        },
      ) => service.deleteLocalHistory(input),
    ),
    dropUpload: command(
      "drop-upload",
      (service, input: { readonly conversationId: string; readonly attachmentId: string }) =>
        service.dropUpload(input.conversationId, input.attachmentId),
    ),
    localAttachment: command(
      "local-attachment",
      (
        service,
        input: {
          readonly conversationId: string;
          readonly seq: number;
          readonly attachment: ChatMessageAttachment;
          /** False: only this device's copy, never fetched (a thumbnail before it is opened). */
          readonly download?: boolean;
        },
      ) =>
        service.localAttachment(input.conversationId, input.seq, input.attachment, {
          download: input.download ?? true,
        }),
    ),
    setHidden: command(
      "set-hidden",
      (service, input: { readonly conversationId: string; readonly hidden: boolean }) =>
        service.setHidden(input.conversationId, input.hidden),
    ),
    clearConversation: command("clear-conversation", (service, conversationId: string) =>
      service.clearConversation(conversationId),
    ),
    /** Opening a conversation from search brings it back to the list if it was hidden. */
    reveal: command("reveal", (service, conversationId: string) => service.reveal(conversationId)),
    setMuted: command(
      "set-muted",
      (service, input: { readonly conversationId: string; readonly muted: boolean }) =>
        service.setMuted(input.conversationId, input.muted),
    ),
    renameGroup: command(
      "rename-group",
      (service, input: { readonly conversationId: string; readonly title: string }) =>
        service.renameGroup(input.conversationId, input.title),
    ),
    setMemberRole: command(
      "set-member-role",
      (
        service,
        input: {
          readonly conversationId: string;
          readonly userId: string;
          readonly role: "admin" | "member";
        },
      ) => service.setMemberRole(input.conversationId, input.userId, input.role),
    ),
    removeMember: command(
      "remove-member",
      (service, input: { readonly conversationId: string; readonly userId: string }) =>
        service.removeMember(input.conversationId, input.userId),
    ),
    leaveGroup: command("leave-group", (service, conversationId: string) =>
      service.leaveGroup(conversationId),
    ),
    transferGroup: command(
      "transfer-group",
      (service, input: { readonly conversationId: string; readonly userId: string }) =>
        service.transferGroup(input.conversationId, input.userId),
    ),
    dissolveGroup: command("dissolve-group", (service, conversationId: string) =>
      service.dissolveGroup(conversationId),
    ),
    createGroupLink: command(
      "create-group-link",
      (
        service,
        input: {
          readonly conversationId: string;
          readonly expiresInSeconds: number;
          readonly maxUses: number;
        },
      ) =>
        service.createGroupLink(input.conversationId, {
          expiresInSeconds: input.expiresInSeconds,
          maxUses: input.maxUses,
        }),
    ),
    revokeGroupLink: command(
      "revoke-group-link",
      (service, input: { readonly conversationId: string; readonly inviteId: string }) =>
        service.revokeGroupLink(input.conversationId, input.inviteId),
    ),
    joinGroup: command("join-group", (service, token: string) => service.joinGroup(token)),
    inviteContacts: command(
      "invite-contacts",
      (
        service,
        input: { readonly conversationId: string; readonly userIds: ReadonlyArray<string> },
      ) => service.inviteContacts(input.conversationId, input.userIds),
    ),
    revokeInvitation: command(
      "revoke-invitation",
      (service, input: { readonly conversationId: string; readonly invitationId: string }) =>
        service.revokeInvitation(input.conversationId, input.invitationId),
    ),
    previewInvitation: command("preview-invitation", (service, invitationId: string) =>
      service.previewInvitation(invitationId),
    ),
    acceptInvitation: command("accept-invitation", (service, invitationId: string) =>
      service.acceptInvitation(invitationId),
    ),
    declineInvitation: command("decline-invitation", (service, invitationId: string) =>
      service.declineInvitation(invitationId),
    ),
    addContact: command("add-contact", (service, query: string) => service.addContact(query)),
    acceptContactRequest: command("accept-contact-request", (service, requestId: string) =>
      service.acceptContactRequest(requestId),
    ),
    ignoreContactRequest: command("ignore-contact-request", (service, requestId: string) =>
      service.ignoreContactRequest(requestId),
    ),
    blockContactRequest: command("block-contact-request", (service, requestId: string) =>
      service.blockContactRequest(requestId),
    ),
    withdrawContactRequest: command("withdraw-contact-request", (service, requestId: string) =>
      service.withdrawContactRequest(requestId),
    ),
    updateBot: command(
      "update-bot",
      (
        service,
        input: {
          readonly conversationId: string;
          readonly botId: string;
          readonly paused?: boolean;
          readonly name?: string;
          readonly policy?: ChatBotPolicy;
          readonly instructions?: string;
          readonly instructionsPublic?: boolean;
          /** Its permissions, with each ★ one the owner confirmed. */
          readonly grant?: ChatBotGrant;
          readonly confirmHighRisk?: ReadonlyArray<FwaiPermissionId>;
        },
      ) => {
        const { conversationId, botId, ...change } = input;
        return service.updateBot(conversationId, botId, change);
      },
    ),
    /**
     * Changes some of a bot's policy. An update carries the whole policy, so a bot's changes run
     * one after another, each on what the one before it left.
     */
    updateBotPolicy: createRuntimeCommand(runtime, {
      label: "chat:update-bot-policy",
      concurrency: { mode: "serial", key: ({ bot }: BotPolicyUpdate) => bot.id },
      execute: ({ conversationId, bot, change }: BotPolicyUpdate, registry) =>
        conversations.pipe(
          Effect.flatMap((service) => {
            const current =
              registry.get(groupAtom(conversationId)).bots.find((item) => item.id === bot.id) ??
              bot;
            return service.updateBot(conversationId, bot.id, {
              policy: mergedChatBotPolicy(current.policy, change),
            });
          }),
        ),
    }),
    setBotCap: command(
      "set-bot-cap",
      (service, input: { readonly conversationId: string; readonly cap: ChatBotGroupCap }) =>
        service.setBotCap(input.conversationId, input.cap),
    ),
    removeBot: command(
      "remove-bot",
      (service, input: { readonly conversationId: string; readonly botId: string }) =>
        service.removeBot(input.conversationId, input.botId),
    ),
    cancelBotDelivery: command(
      "cancel-bot-delivery",
      (service, input: { readonly conversationId: string; readonly deliveryId: string }) =>
        service.cancelBotDelivery(input.conversationId, input.deliveryId),
    ),
    retryBotDelivery: command(
      "retry-bot-delivery",
      (service, input: { readonly conversationId: string; readonly deliveryId: string }) =>
        service.retryBotDelivery(input.conversationId, input.deliveryId),
    ),
    // fwai: a group AI's permission cards (the permissions design §7).
    botPermissionRequests: command(
      "bot-permission-requests",
      (service, _input: void) => service.botPermissionRequests,
    ),
    decideBotPermission: command(
      "decide-bot-permission",
      (
        service,
        input: {
          readonly conversationId: string;
          readonly requestId: string;
          readonly decision: RelayChatBotPermissionDecisionRequest;
        },
      ) => service.decideBotPermission(input.conversationId, input.requestId, input.decision),
    ),
    cancelBotPermission: command(
      "cancel-bot-permission",
      (service, input: { readonly conversationId: string; readonly requestId: string }) =>
        service.cancelBotPermission(input.conversationId, input.requestId),
    ),
    pauseBotPermissions: command(
      "pause-bot-permissions",
      (
        service,
        input: {
          readonly conversationId: string;
          readonly botId: string;
          readonly paused: boolean;
        },
      ) => service.pauseBotPermissions(input.conversationId, input.botId, input.paused),
    ),
    stopBotChain: command(
      "stop-bot-chain",
      (service, input: { readonly conversationId: string; readonly chainId: string }) =>
        service.stopBotChain(input.conversationId, input.chainId),
    ),
    setBotScheduleEnabled: command(
      "set-bot-schedule-enabled",
      (
        service,
        input: {
          readonly conversationId: string;
          readonly botId: string;
          readonly scheduleId: string;
          readonly enabled: boolean;
        },
      ) =>
        service.setBotScheduleEnabled(
          input.conversationId,
          input.botId,
          input.scheduleId,
          input.enabled,
        ),
    ),
    deleteBotSchedule: command(
      "delete-bot-schedule",
      (
        service,
        input: {
          readonly conversationId: string;
          readonly botId: string;
          readonly scheduleId: string;
        },
      ) => service.deleteBotSchedule(input.conversationId, input.botId, input.scheduleId),
    ),
    confirmBotSchedule: command(
      "confirm-bot-schedule",
      (
        service,
        input: {
          readonly conversationId: string;
          readonly botId: string;
          readonly scheduleId: string;
          readonly updatedAt: string;
        },
      ) =>
        service.confirmBotSchedule(
          input.conversationId,
          input.botId,
          input.scheduleId,
          input.updatedAt,
        ),
    ),
  };
}
