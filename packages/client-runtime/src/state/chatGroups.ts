// fwai: group rules both clients share: who may do what, and who can be invited.
import { CHAT_INVITATIONS_PER_REQUEST_MAX } from "@t3tools/contracts";
import type {
  ChatConversationSummary,
  ChatGroupPermission,
  ChatInvitation,
  ChatMemberRole,
  ChatParticipant,
} from "@t3tools/contracts";

/** Link lifetimes and use counts the invite-link sheet offers; the relay caps them at 30 days and 100. */
export const CHAT_GROUP_LINK_EXPIRY_DAYS = [1, 7, 30] as const;
export const CHAT_GROUP_LINK_USES = [1, 10, 100] as const;
export const CHAT_DAY_SECONDS = 24 * 60 * 60;

export function chatActiveMembers(
  summary: Pick<ChatConversationSummary, "members">,
): ReadonlyArray<ChatParticipant> {
  return summary.members.filter((member) => member.state === "active");
}

export function chatSelfRole(
  summary: Pick<ChatConversationSummary, "members">,
  selfId: string | null,
): ChatMemberRole | null {
  return (
    summary.members.find((member) => member.userId === selfId && member.state === "active")?.role ??
    null
  );
}

/**
 * Where the caller stands in a group: their role while active, and what the relay says the
 * role lets them do. Older relays send no `permissions`; then the old role rules apply.
 */
export interface ChatGroupAccess {
  readonly role: ChatMemberRole | null;
  readonly permissions?: ReadonlyArray<ChatGroupPermission> | undefined;
}

export function chatGroupAccess(
  summary: Pick<ChatConversationSummary, "members" | "permissions">,
  selfId: string | null,
): ChatGroupAccess {
  return { role: chatSelfRole(summary, selfId), permissions: summary.permissions };
}

const RANK: Record<ChatMemberRole, number> = { member: 0, admin: 1, owner: 2 };

/** The role rules of relays that send no permissions: the relay's role table, one to one. */
const LEGACY_LEAST_ROLE: Partial<Record<ChatGroupPermission, ChatMemberRole>> = {
  "chat.groups.read": "member",
  "chat.groups.update": "admin",
  "chat.groups.delete": "owner",
  "chat.groups.transfer": "owner",
  "chat.roles.set": "owner",
  "chat.members.invite": "member",
  "chat.members.remove": "admin",
  "chat.invitations.manage": "admin",
  "chat.links.manage": "admin",
  "chat.messages.read": "member",
  "chat.messages.send": "member",
  "chat.messages.attach": "member",
  "chat.messages.recall": "admin",
  "chat.bots.add": "member",
  "chat.bots.invoke": "member",
  "chat.bots.remove": "admin",
  "chat.deliveries.cancel": "admin",
  "chat.chains.stop": "admin",
  "chat.schedules.confirm": "admin",
  "chat.schedules.manage": "admin",
};

/** Whether the caller's role, as the relay reports it, lets them do `permission` here. */
export function chatGroupAllows(access: ChatGroupAccess, permission: ChatGroupPermission): boolean {
  if (access.role === null) return false;
  if (access.permissions !== undefined) return access.permissions.includes(permission);
  const least = LEGACY_LEAST_ROLE[permission];
  return least !== undefined && RANK[access.role] >= RANK[least];
}

/** Removing someone, or deleting their messages, reaches only lower roles. */
export function chatOutranks(actor: ChatMemberRole | null, target: ChatMemberRole): boolean {
  return actor !== null && RANK[actor] > RANK[target];
}

export type ChatMemberAction = "makeAdmin" | "makeMember" | "makeOwner" | "remove";

/**
 * What the caller may do to another active member: the owner runs everyone, admins remove
 * members. A group the caller cannot send in (`canSend` false, e.g. an organization stopped
 * sharing outside) refuses role changes as it refuses invitations, renames and links; removing
 * and handing over still work.
 */
export function chatMemberActions(
  access: ChatGroupAccess,
  target: Pick<ChatParticipant, "role" | "state">,
  canSend = true,
): ReadonlyArray<ChatMemberAction> {
  if (target.state !== "active" || target.role === "owner") return [];
  const actions: Array<ChatMemberAction> = [];
  if (canSend && chatGroupAllows(access, "chat.roles.set")) {
    actions.push(target.role === "admin" ? "makeMember" : "makeAdmin");
  }
  if (chatGroupAllows(access, "chat.groups.transfer")) actions.push("makeOwner");
  if (chatGroupAllows(access, "chat.members.remove") && chatOutranks(access.role, target.role)) {
    actions.push("remove");
  }
  return actions;
}

/** Whether the caller may take back a waiting invitation, as the relay decides it. */
export function chatCanRevokeInvitation(
  invitation: Pick<ChatInvitation, "inviterUserId">,
  access: ChatGroupAccess,
  selfId: string | null,
): boolean {
  return chatGroupAllows(
    access,
    invitation.inviterUserId === selfId ? "chat.members.invite" : "chat.invitations.manage",
  );
}

export interface ChatInvitePerson {
  readonly userId: string;
  readonly username: string | null;
  readonly external: boolean;
}

export type ChatInviteCandidate = ChatInvitePerson & {
  /** `pending` waits on an earlier invitation; `unknown` has never used fwai. */
  readonly status: "available" | "pending" | "unknown";
};

/** Colleagues then external contacts, once each, without yourself and the group's active members. */
export function chatInviteCandidates(input: {
  readonly colleagues: ReadonlyArray<{ readonly user_id: string; readonly username: string }>;
  readonly contacts: ReadonlyArray<{ readonly userId: string; readonly username: string | null }>;
  readonly selfId: string | null;
  readonly members: ReadonlyArray<Pick<ChatParticipant, "userId" | "state">>;
  readonly pending: ReadonlyArray<Pick<ChatInvitation, "inviteeUserId">>;
  readonly unknownAccounts: ReadonlySet<string>;
  readonly blocked: ReadonlySet<string>;
}): ReadonlyArray<ChatInviteCandidate> {
  const skip = new Set(
    input.members.filter((member) => member.state === "active").map((member) => member.userId),
  );
  if (input.selfId !== null) skip.add(input.selfId);
  const pending = new Set(input.pending.map((invitation) => invitation.inviteeUserId));
  const people: Array<ChatInvitePerson> = [
    ...input.colleagues.map((member) => ({
      userId: member.user_id,
      username: member.username,
      external: false,
    })),
    ...input.contacts.map((contact) => ({
      userId: contact.userId,
      username: contact.username,
      external: true,
    })),
  ];
  const seen = new Set<string>();
  const result: Array<ChatInviteCandidate> = [];
  for (const person of people) {
    if (skip.has(person.userId) || seen.has(person.userId) || input.blocked.has(person.userId)) {
      continue;
    }
    seen.add(person.userId);
    result.push({
      ...person,
      status: input.unknownAccounts.has(person.userId)
        ? "unknown"
        : pending.has(person.userId)
          ? "pending"
          : "available",
    });
  }
  return result;
}

/** Picks or unpicks someone to invite; a pick past what one request may name is ignored. */
export function chatToggleInvitee(
  selected: ReadonlySet<string>,
  userId: string,
): ReadonlySet<string> {
  const next = new Set(selected);
  if (next.has(userId)) next.delete(userId);
  else if (next.size < CHAT_INVITATIONS_PER_REQUEST_MAX) next.add(userId);
  else return selected;
  return next;
}

/** Candidates whose name contains the query, ignoring case; everyone for an empty one. */
export function chatFilterPeople<P extends { readonly username: string | null }>(
  people: ReadonlyArray<P>,
  query: string,
): ReadonlyArray<P> {
  const needle = query.trim().toLowerCase();
  if (needle.length === 0) return people;
  return people.filter((person) => (person.username ?? "").toLowerCase().includes(needle));
}
