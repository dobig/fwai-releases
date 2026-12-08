// fwai: group rules both clients share: who may do what, and who can be invited.
import { CHAT_INVITATIONS_PER_REQUEST_MAX } from "@t3tools/contracts";
import type {
  ChatConversationSummary,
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

export type ChatMemberAction = "makeAdmin" | "makeMember" | "makeOwner" | "remove";

/**
 * What the caller may do to another active member: the owner runs everyone, admins remove
 * members. A group the caller cannot send in (`canSend` false, e.g. an organization stopped
 * sharing outside) refuses role changes as it refuses invitations, renames and links; removing
 * and handing over still work.
 */
export function chatMemberActions(
  callerRole: ChatMemberRole | null,
  target: Pick<ChatParticipant, "role" | "state">,
  canSend = true,
): ReadonlyArray<ChatMemberAction> {
  if (target.state !== "active" || target.role === "owner") return [];
  if (callerRole === "owner") {
    return canSend
      ? [target.role === "admin" ? "makeMember" : "makeAdmin", "makeOwner", "remove"]
      : ["makeOwner", "remove"];
  }
  if (callerRole === "admin" && target.role === "member") return ["remove"];
  return [];
}

/** Whether the caller may take back a waiting invitation: their own, or any for owners and admins. */
export function chatCanRevokeInvitation(
  invitation: Pick<ChatInvitation, "inviterUserId">,
  selfId: string | null,
  manager: boolean,
): boolean {
  return manager || invitation.inviterUserId === selfId;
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
