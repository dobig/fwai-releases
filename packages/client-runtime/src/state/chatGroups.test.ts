import { describe, expect, it } from "vite-plus/test";

import { CHAT_INVITATIONS_PER_REQUEST_MAX } from "@t3tools/contracts";

import {
  chatFilterPeople,
  chatInviteCandidates,
  chatMemberActions,
  chatToggleInvitee,
} from "./chatGroups.ts";

describe("chatMemberActions", () => {
  const active = (role: "owner" | "admin" | "member") => ({ role, state: "active" as const });

  it("lets the owner change roles, hand over and remove", () => {
    expect(chatMemberActions("owner", active("member"))).toEqual([
      "makeAdmin",
      "makeOwner",
      "remove",
    ]);
    expect(chatMemberActions("owner", active("admin"))).toEqual([
      "makeMember",
      "makeOwner",
      "remove",
    ]);
  });

  it("lets admins remove members only, and nobody act on the owner", () => {
    expect(chatMemberActions("admin", active("member"))).toEqual(["remove"]);
    expect(chatMemberActions("admin", active("admin"))).toEqual([]);
    expect(chatMemberActions("admin", active("owner"))).toEqual([]);
    expect(chatMemberActions("member", active("member"))).toEqual([]);
    expect(chatMemberActions("owner", { role: "member", state: "left" })).toEqual([]);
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
    expect(chatMemberActions("owner", { role: "admin", state: "active" }, false)).toEqual([
      "makeOwner",
      "remove",
    ]);
    expect(chatMemberActions("admin", { role: "member", state: "active" }, false)).toEqual([
      "remove",
    ]);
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
