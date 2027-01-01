import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "../baseSchemas.ts";
import { isRuntimeModeAbove, RuntimeMode } from "../providerPolicy.ts";
import { CHAT_GROUP_PERMISSIONS, ChatGroupPermission } from "./chatGroupPermissions.ts";
import {
  FWAI_PERMISSION_IDS,
  FWAI_PERMISSIONS,
  type FwaiPermissionId,
  FwaiPermissionId as FwaiPermissionIdSchema,
  type FwaiPermissionSpec,
  fwaiPermissionDomain,
} from "./permissions.ts";

// fwai: what a group's bot may do (the permissions design §1, §4, §8). The relay keeps each bot's
// grant, group side (`chat.*`) and machine side (`fwai.*`); the owner's environment keeps one
// machine ceiling for all its group AIs, bounding the machine side whatever the relay says. Both
// are worked out again on every tool call; nothing here is frozen into a delivery.

/** 普通 (the default), 开发 (may ask for more) and 所有（主人）. */
const CHAT_BOT_PRESETS = ["standard", "developer", "owner"] as const;
export const ChatBotPreset = Schema.Literals(CHAT_BOT_PRESETS);
export type ChatBotPreset = typeof ChatBotPreset.Type;

const spec = (id: FwaiPermissionId): FwaiPermissionSpec => FWAI_PERMISSIONS[id];
const grantableToBots = (id: FwaiPermissionId) => spec(id).bot !== "never";

/** The group-side permissions a bot may be granted; `chat.messages.read` it always holds. */
export const CHAT_BOT_GROUP_PERMISSIONS: ReadonlyArray<ChatGroupPermission> =
  CHAT_GROUP_PERMISSIONS.filter((id) => grantableToBots(id));

/**
 * What its owner holds over the bot itself, whatever their role, so lends it: its own schedules,
 * configuring, pausing or removing it, and cancelling its requests. Everything else, recalling
 * others' messages included, is the owner's role in the group.
 */
export const CHAT_BOT_OWNER_LENDS: ReadonlySet<ChatGroupPermission> = new Set<ChatGroupPermission>([
  "chat.schedules.create",
  "chat.schedules.manage",
  "chat.bots.configure",
  "chat.bots.pause",
  "chat.bots.remove",
  "chat.deliveries.cancel",
]);

/** The machine-side permissions a bot may be granted: every `fwai.*` but the ⛔ ones. */
export const CHAT_BOT_MACHINE_PERMISSIONS: ReadonlyArray<FwaiPermissionId> =
  FWAI_PERMISSION_IDS.filter((id) => fwaiPermissionDomain(id) === "fwai" && grantableToBots(id));

const standardOf = <A extends FwaiPermissionId>(ids: ReadonlyArray<A>) =>
  ids.filter((id) => spec(id).standard === true);

const CHAT_BOT_STANDARD_GROUP_PERMISSIONS = standardOf(CHAT_BOT_GROUP_PERMISSIONS);
const CHAT_BOT_STANDARD_MACHINE_PERMISSIONS = standardOf(CHAT_BOT_MACHINE_PERMISSIONS);

/** Granted per MCP server: the names of the owner's servers the bot may use. */
const McpServerNames = Schema.Array(TrimmedNonEmptyString.check(Schema.isMaxLength(128))).check(
  Schema.isMaxLength(200),
);

/** A bot's grant in one group, as its owner set it (the relay keeps it). */
export const ChatBotGrant = Schema.Struct({
  preset: ChatBotPreset,
  chat: Schema.Array(ChatGroupPermission),
  fwai: Schema.Array(FwaiPermissionIdSchema),
  /** With `fwai.mcp.external`: which of the owner's other MCP servers. */
  mcpServers: McpServerNames,
  /**
   * The mode the bot's topic side chats run in. `full-access` runs them in full access whatever
   * the bound thread's mode; another mode caps the bound thread's; null keeps the bound thread's.
   */
  runtimeMode: Schema.NullOr(RuntimeMode),
  /** Converted from the old `fullAccess` switch: its owner is told once. */
  converted: Schema.optional(Schema.Literal("fullAccess")),
});
export type ChatBotGrant = typeof ChatBotGrant.Type;

/**
 * The most of its environment any group AI there holds on the machine side, whatever its grant:
 * one per environment, kept there and changed only by the owner's own sessions.
 */
export const ChatBotMachineCeiling = Schema.Struct({
  fwai: Schema.Array(FwaiPermissionIdSchema),
  mcpServers: McpServerNames,
});
export type ChatBotMachineCeiling = typeof ChatBotMachineCeiling.Type;

/**
 * What a write of a grant or ceiling must carry: every ★ permission it adds beyond the default
 * preset, each confirmed by its owner (`fwai.mcp.external` for newly granted MCP servers).
 */
export const ChatBotHighRiskConfirmation = Schema.Array(FwaiPermissionIdSchema).check(
  Schema.isMaxLength(FWAI_PERMISSION_IDS.length),
);

/** Fields of a request that sets a bot's grant. */
export const ChatBotGrantWriteFields = {
  grant: Schema.optional(ChatBotGrant),
  /** The ★ permissions the owner confirmed one by one; see `chatBotUnconfirmedHighRisk`. */
  confirmHighRisk: Schema.optional(ChatBotHighRiskConfirmation),
};

/**
 * Fields the relay adds to a bot for its owner and its environment only: the grant as it stands
 * (an older bot's converted from its policy) and what the group side comes to now.
 */
export const ChatBotGrantReadFields = {
  grant: Schema.optional(ChatBotGrant),
  /**
   * The grant's group side within the owner's own permissions here and the group's cap (see
   * `RelayChatBotsResponse.botCap`), worked out on every read.
   */
  groupPermissions: Schema.optional(Schema.Array(ChatGroupPermission)),
};

const sorted = <A extends string>(ids: Iterable<A>): ReadonlyArray<A> => [...new Set(ids)].sort();

/**
 * Until its owner changes it: every machine-side permission a 开发 bot may ask for, so asking and
 * approving is enough; no other MCP server.
 */
export const DEFAULT_CHAT_BOT_MACHINE_CEILING: ChatBotMachineCeiling = {
  fwai: sorted(CHAT_BOT_MACHINE_PERMISSIONS),
  mcpServers: [],
};

/**
 * What 开发 holds on the machine side beyond 普通: working a pull request through to merged in its
 * own projects. The ★ ones among them still want its owner's confirming one by one.
 */
export const CHAT_BOT_DEVELOPER_MACHINE_EXTRAS: ReadonlyArray<FwaiPermissionId> = [
  "fwai.pulls.merge",
  "fwai.pulls.watch",
  "fwai.pulls.link",
  "fwai.pulls.configure",
  "fwai.worktrees.write",
];

const presetMachinePermissions = (preset: ChatBotPreset): ReadonlyArray<FwaiPermissionId> => {
  switch (preset) {
    case "owner":
      return sorted(CHAT_BOT_MACHINE_PERMISSIONS);
    case "developer":
      return sorted([
        ...CHAT_BOT_STANDARD_MACHINE_PERMISSIONS,
        ...CHAT_BOT_DEVELOPER_MACHINE_EXTRAS,
      ]);
    case "standard":
      return sorted(CHAT_BOT_STANDARD_MACHINE_PERMISSIONS);
  }
};

/** A preset's grant before any change by hand. */
export const chatBotPresetGrant = (preset: ChatBotPreset): ChatBotGrant => ({
  preset,
  chat:
    preset === "owner" ? CHAT_BOT_GROUP_PERMISSIONS : sorted(CHAT_BOT_STANDARD_GROUP_PERMISSIONS),
  fwai: presetMachinePermissions(preset),
  mcpServers: [],
  runtimeMode: null,
});

/** The old policy's switches, as a bot from before grants has them. */
export interface ChatBotLegacyPolicy {
  readonly fullAccess?: boolean | undefined;
  readonly runtimeModeCeiling: RuntimeMode | null;
  readonly allowSchedules: boolean;
}

/**
 * An older bot's grant (the permissions design §8): `fullAccess` becomes 开发 with full-access
 * side chats but 普通's machine side (no `pull_request_merge`: its owner never confirmed it), the
 * ceiling caps the side chats, `allowSchedules` is `chat.schedules.create`. Who may wake it stays
 * `mentionPolicy`.
 */
export const chatBotGrantFromPolicy = (policy: ChatBotLegacyPolicy): ChatBotGrant => {
  const fullAccess = policy.fullAccess === true;
  const base = chatBotPresetGrant("standard");
  return {
    ...base,
    preset: fullAccess ? "developer" : "standard",
    chat: policy.allowSchedules
      ? base.chat
      : base.chat.filter((id) => id !== "chat.schedules.create"),
    runtimeMode: fullAccess ? "full-access" : policy.runtimeModeCeiling,
    ...(fullAccess ? { converted: "fullAccess" as const } : {}),
  };
};

/** The old policy's switches as a grant reads, for clients and environments that know no grants. */
export const chatBotPolicyFieldsOf = (grant: ChatBotGrant) => ({
  fullAccess: grant.runtimeMode === "full-access",
  runtimeModeCeiling: grant.runtimeMode === "full-access" ? null : grant.runtimeMode,
  allowSchedules: grant.chat.includes("chat.schedules.create"),
});

/**
 * A policy an older client wrote, applied to a grant: its run mode and schedules switch; the
 * rest of the grant stays. Only turning `fullAccess` on (it was off in `previous`) makes a 普通
 * grant 开发; a write that leaves it on keeps the preset the owner chose since.
 */
export const chatBotGrantWithPolicy = (
  grant: ChatBotGrant,
  policy: ChatBotLegacyPolicy,
  previous?: Pick<ChatBotLegacyPolicy, "fullAccess">,
): ChatBotGrant => {
  const fromPolicy = chatBotGrantFromPolicy(policy);
  const chat = new Set(grant.chat);
  if (policy.allowSchedules) chat.add("chat.schedules.create");
  else chat.delete("chat.schedules.create");
  return {
    ...grant,
    preset:
      policy.fullAccess === true && previous?.fullAccess !== true && grant.preset === "standard"
        ? "developer"
        : grant.preset,
    chat: sorted(chat),
    runtimeMode: fromPolicy.runtimeMode,
  };
};

/** Why a grant cannot be stored: a ⛔ permission, or one of the wrong side. Null when it can. */
export const chatBotGrantRefusal = (
  grant: Pick<ChatBotGrant, "chat" | "fwai">,
): "not_grantable" | null => {
  const groupOk = grant.chat.every((id) =>
    (CHAT_BOT_GROUP_PERMISSIONS as ReadonlyArray<string>).includes(id),
  );
  const machineOk = grant.fwai.every((id) =>
    (CHAT_BOT_MACHINE_PERMISSIONS as ReadonlyArray<string>).includes(id),
  );
  return groupOk && machineOk ? null : "not_grantable";
};

/** As stored: sorted, without repeats, `chat.messages.read` always in. */
export const normalizeChatBotGrant = (grant: ChatBotGrant): ChatBotGrant => ({
  ...grant,
  chat: sorted([...grant.chat, "chat.messages.read"]),
  fwai: sorted(grant.fwai),
  mcpServers: sorted(grant.mcpServers),
});

export const normalizeChatBotMachineCeiling = (
  ceiling: ChatBotMachineCeiling,
): ChatBotMachineCeiling => ({
  fwai: sorted(ceiling.fwai),
  mcpServers: sorted(ceiling.mcpServers),
});

/** The ceiling grown by `add`; nothing taken away. */
export const chatBotMachineCeilingWith = (
  ceiling: ChatBotMachineCeiling,
  add: ChatBotMachineCeiling,
): ChatBotMachineCeiling =>
  normalizeChatBotMachineCeiling({
    fwai: [...ceiling.fwai, ...add.fwai],
    mcpServers: [...ceiling.mcpServers, ...add.mcpServers],
  });

/**
 * What a grant holds on the machine side past the ceiling: kept in the grant, not in effect until
 * the ceiling holds it again.
 */
export const chatBotMachineOutsideCeiling = (
  grant: Pick<ChatBotGrant, "fwai" | "mcpServers">,
  ceiling: ChatBotMachineCeiling,
): ChatBotMachineCeiling => ({
  fwai: sorted(grant.fwai.filter((id) => !ceiling.fwai.includes(id))),
  mcpServers: sorted(grant.mcpServers.filter((name) => !ceiling.mcpServers.includes(name))),
});

/**
 * The ★ permissions `next` adds over `previous` that the default preset does not hold and the
 * owner did not confirm; empty when the write may go. New MCP servers count as
 * `fwai.mcp.external`.
 */
export const chatBotUnconfirmedHighRisk = (
  previous: Pick<ChatBotGrant, "chat" | "fwai" | "mcpServers"> | undefined,
  next: Pick<ChatBotGrant, "chat" | "fwai" | "mcpServers">,
  confirmed: ReadonlyArray<FwaiPermissionId> = [],
): ReadonlyArray<FwaiPermissionId> => {
  const had = new Set<FwaiPermissionId>(
    previous === undefined
      ? [...CHAT_BOT_STANDARD_GROUP_PERMISSIONS, ...CHAT_BOT_STANDARD_MACHINE_PERMISSIONS]
      : [...previous.chat, ...previous.fwai],
  );
  const added = new Set<FwaiPermissionId>(
    [...next.chat, ...next.fwai].filter(
      (id) => !had.has(id) && spec(id).high === true && spec(id).standard !== true,
    ),
  );
  const servers = new Set(previous?.mcpServers ?? []);
  if (next.mcpServers.some((name) => !servers.has(name))) added.add("fwai.mcp.external");
  return sorted([...added].filter((id) => !confirmed.includes(id)));
};

/** A grant whose bot may ask for permissions it lacks (开发 and 所有), once asking exists. */
export const chatBotGrantRequestable = (grant: Pick<ChatBotGrant, "preset">): boolean =>
  grant.preset !== "standard";

/**
 * What a group's `chat.bots.cap` can hold back from its bots (the permissions design §1, §5):
 * every group-side permission a bot may be granted but `chat.messages.read`, which it always has.
 */
export const CHAT_BOT_CAPPABLE_PERMISSIONS: ReadonlyArray<ChatGroupPermission> =
  CHAT_BOT_GROUP_PERMISSIONS.filter((id) => spec(id).bot !== "always");

/**
 * A group's cap on its bots' group side: the cappable permissions any bot there may still hold.
 * Null, the default, holds nothing back.
 */
export const ChatBotGroupCap = Schema.NullOr(
  Schema.Array(ChatGroupPermission).check(Schema.isMaxLength(CHAT_GROUP_PERMISSIONS.length)),
);
export type ChatBotGroupCap = typeof ChatBotGroupCap.Type;

/** As stored: only cappable permissions, sorted; a cap that holds nothing back is null. */
export const normalizeChatBotGroupCap = (cap: ChatBotGroupCap): ChatBotGroupCap => {
  if (cap === null) return null;
  const kept = sorted(cap.filter((id) => CHAT_BOT_CAPPABLE_PERMISSIONS.includes(id)));
  return kept.length === CHAT_BOT_CAPPABLE_PERMISSIONS.length ? null : kept;
};

/** Whether a group's cap lets its bots hold `permission`: never a ⛔ one, always an always-on one. */
export const chatBotGroupCapAllows = (
  cap: ChatBotGroupCap,
  permission: ChatGroupPermission,
): boolean => {
  const bot = spec(permission).bot;
  if (bot === "never") return false;
  if (bot === "always") return true;
  return cap === null || cap.includes(permission);
};

/** The machine side a bot holds now: its grant within the ceiling, never a ⛔ one. */
export const chatBotMachinePermissions = (
  grant: Pick<ChatBotGrant, "fwai" | "mcpServers">,
  ceiling: ChatBotMachineCeiling,
) => {
  const capped = new Set(ceiling.fwai);
  const fwai = new Set(
    grant.fwai.filter(
      (id) =>
        capped.has(id) && (CHAT_BOT_MACHINE_PERMISSIONS as ReadonlyArray<string>).includes(id),
    ),
  );
  const capServers = new Set(ceiling.mcpServers);
  const mcpServers = new Set(
    fwai.has("fwai.mcp.external") ? grant.mcpServers.filter((name) => capServers.has(name)) : [],
  );
  return {
    fwai: fwai as ReadonlySet<FwaiPermissionId>,
    mcpServers: mcpServers as ReadonlySet<string>,
  };
};

/**
 * The mode a topic side chat runs in, set on every dispatch, up or down (the permissions design
 * §6a.10): the grant's `full-access` whatever the bound thread's, another mode capping it.
 */
export const chatBotTopicRuntimeMode = (
  grantMode: RuntimeMode | null,
  boundThreadMode: RuntimeMode,
): RuntimeMode => {
  if (grantMode === null) return boundThreadMode;
  if (grantMode === "full-access") return "full-access";
  return isRuntimeModeAbove(boundThreadMode, grantMode) ? grantMode : boundThreadMode;
};
