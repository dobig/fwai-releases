import { describe, expect, it } from "vite-plus/test";

import { CHAT_INVITATIONS_PER_REQUEST_MAX } from "@t3tools/contracts";

import {
  chatCanRevokeInvitation,
  chatFilterPeople,
  chatGroupAllows,
  chatInviteCandidates,
  chatMemberActions,
  chatToggleInvitee,
} from "./chatGroups.ts";

describe("chatMemberActions", () => {
  const active = (role: "owner" | "admin" | "member") => ({ role, state: "active" as const });

  it("lets the owner change roles, hand over and remove", () => {
    expect(chatMemberActions({ role: "owner" }, active("member"))).toEqual([
      "makeAdmin",
      "makeOwner",
      "remove",
    ]);
    expect(chatMemberActions({ role: "owner" }, active("admin"))).toEqual([
      "makeMember",
      "makeOwner",
      "remove",
    ]);
  });

  it("lets admins remove members only, and nobody act on the owner", () => {
    expect(chatMemberActions({ role: "admin" }, active("member"))).toEqual(["remove"]);
    expect(chatMemberActions({ role: "admin" }, active("admin"))).toEqual([]);
    expect(chatMemberActions({ role: "admin" }, active("owner"))).toEqual([]);
    expect(chatMemberActions({ role: "member" }, active("member"))).toEqual([]);
    expect(chatMemberActions({ role: "owner" }, { role: "member", state: "left" })).toEqual([]);
  });
});

describe("chatGroupAllows", () => {
  it("follows the relay's permissions, by role only when the relay sends none", () => {
    expect(chatGroupAllows({ role: "admin" }, "chat.links.manage")).toBe(true);
    expect(chatGroupAllows({ role: "member" }, "chat.links.manage")).toBe(false);
    expect(chatGroupAllows({ role: "admin", permissions: [] }, "chat.links.manage")).toBe(false);
    expect(
      chatGroupAllows({ role: "member", permissions: ["chat.links.manage"] }, "chat.links.manage"),
    ).toBe(true);
    expect(
      chatGroupAllows({ role: null, permissions: ["chat.links.manage"] }, "chat.links.manage"),
    ).toBe(false);
    expect(
      chatMemberActions(
        { role: "owner", permissions: ["chat.members.remove"] },
        { role: "admin", state: "active" },
      ),
    ).toEqual(["remove"]);
  });

  it("revokes your own invitation by invite, others' by managing invitations", () => {
    const mine = { inviterUserId: "usr_me" };
    const theirs = { inviterUserId: "usr_bob" };
    const revoke = (
      invitation: typeof mine,
      access: Parameters<typeof chatCanRevokeInvitation>[1],
    ) => chatCanRevokeInvitation(invitation, access, "usr_me");
    expect(revoke(mine, { role: "member" })).toBe(true);
    expect(revoke(theirs, { role: "member" })).toBe(false);
    expect(revoke(theirs, { role: "admin" })).toBe(true);
    expect(revoke(mine, { role: "admin", permissions: [] })).toBe(false);
    expect(revoke(theirs, { role: "member", permissions: ["chat.invitations.manage"] })).toBe(true);
    expect(revoke(mine, { role: "member", permissions: ["chat.invitations.manage"] })).toBe(false);
    expect(revoke(mine, { role: null })).toBe(false);
  });
});

describe("chatInviteCandidates", () => {
  it("lists colleagues then contacts without yourself, members, blocked people or repeats", () => {
    const candidates = chatInviteCandidates({
      colleagues: [
        { user_id: "me", username: "me" },
        { user_id: "a", username: "a" },
        { user_id: "b", username: "b" },
        { user_id: "c", username: "c" },
        { user_id: "gone", username: "gone" },
      ],
      contacts: [
        { userId: "x", username: "x" },
        { userId: "a", username: "a" },
        { userId: "z", username: null },
      ],
      selfId: "me",
      members: [
        { userId: "me", state: "active" },
        { userId: "b", state: "active" },
        { userId: "gone", state: "left" },
      ],
      pending: [{ inviteeUserId: "c" }],
      unknownAccounts: new Set(["x"]),
      blocked: new Set(["z"]),
    });
    expect(candidates.map((person) => [person.userId, person.status, person.external])).toEqual([
      ["a", "available", false],
      ["c", "pending", false],
      ["gone", "available", false],
      ["x", "unknown", true],
    ]);
  });
});

describe("chatMemberActions in a group the caller cannot send in", () => {
  it("keeps hand over and remove, drops role changes", () => {
    expect(chatMemberActions({ role: "owner" }, { role: "admin", state: "active" }, false)).toEqual(
      ["makeOwner", "remove"],
    );
    expect(
      chatMemberActions({ role: "admin" }, { role: "member", state: "active" }, false),
    ).toEqual(["remove"]);
  });
});

describe("chatToggleInvitee", () => {
  it("stops at what one invite request may name and still unpicks", () => {
    let selected: ReadonlySet<string> = new Set();
    for (let index = 0; index < CHAT_INVITATIONS_PER_REQUEST_MAX + 3; index++) {
      selected = chatToggleInvitee(selected, `u${index}`);
    }
    expect(selected.size).toBe(CHAT_INVITATIONS_PER_REQUEST_MAX);
    expect(selected.has(`u${CHAT_INVITATIONS_PER_REQUEST_MAX}`)).toBe(false);
    expect(chatToggleInvitee(selected, "u0").size).toBe(CHAT_INVITATIONS_PER_REQUEST_MAX - 1);
  });
});

describe("chatFilterPeople", () => {
  it("matches inside names, ignoring case", () => {
    const people = [{ username: "Alice" }, { username: "bob" }, { username: null }];
    expect(chatFilterPeople(people, "LI")).toEqual([{ username: "Alice" }]);
    expect(chatFilterPeople(people, " ")).toEqual(people);
  });
});
