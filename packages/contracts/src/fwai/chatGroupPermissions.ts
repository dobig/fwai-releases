import * as Schema from "effect/Schema";

// fwai: what a group lets someone do. The relay checks each one; clients only show what the
// group summary says the caller holds.

export const CHAT_GROUP_PERMISSIONS = [
  "chat.groups.read",
  "chat.groups.update",
  "chat.groups.delete",
  "chat.groups.transfer",
  "chat.roles.set",
  "chat.members.invite",
  "chat.members.remove",
  "chat.invitations.manage",
  "chat.links.manage",
  "chat.messages.read",
  "chat.messages.send",
  "chat.messages.attach",
  "chat.messages.recall",
  "chat.bots.add",
  "chat.bots.invoke",
  "chat.bots.configure",
  "chat.bots.pause",
  "chat.bots.remove",
  "chat.bots.cap",
  "chat.bots.approve",
  "chat.deliveries.cancel",
  "chat.chains.stop",
  "chat.schedules.create",
  "chat.schedules.confirm",
  "chat.schedules.manage",
] as const;

export const ChatGroupPermission = Schema.Literals(CHAT_GROUP_PERMISSIONS);
export type ChatGroupPermission = typeof ChatGroupPermission.Type;
