// fwai: editing one group AI's permissions (the permissions design §2–§5), on web and mobile. The
// relay keeps the grant; the bot's environment one machine ceiling for all its group AIs. Saving
// first adds to the ceiling what the owner newly granted past it; what the grant held past it
// already stays outside, not in effect.
import {
  CHAT_BOT_GROUP_PERMISSIONS,
  CHAT_BOT_MACHINE_PERMISSIONS,
  CHAT_BOT_OWNER_LENDS,
  type ChatBot,
  type ChatBotGrant,
  type ChatBotGroupCap,
  chatBotGroupCapAllows,
  type ChatBotMachineCeiling,
  type ChatBotMentionPolicy,
  type ChatBotPolicy,
  chatBotPolicyFieldsOf,
  type ChatBotPreset,
  type ChatGroupPermission,
  chatBotGrantFromPolicy,
  chatBotMachineCeilingWith,
  chatBotPresetGrant,
  chatBotUnconfirmedHighRisk,
  DEFAULT_CHAT_BOT_MACHINE_CEILING,
  DEFAULT_CHAT_BOT_POLICY,
  type FwaiChatBotBindErrorReason,
  type FwaiPermissionId,
  fwaiPermissionSpec,
  normalizeChatBotMachineCeiling,
  type RuntimeMode,
} from "@t3tools/contracts";
import { FWAI_PERMISSION_DESCRIPTIONS } from "@t3tools/shared/fwaiPermissionsCopy";
import { mSource, msg, part, plural } from "gt-i18n";
import type { M } from "gt-i18n";

import { chatBindFailureText } from "./chatBots.ts";
import { chatGroupAllows, type ChatGroupAccess } from "./chatGroups.ts";

export const CHAT_BOT_GRANT_COPY = {
  permissions: msg({ context: "section title, what a group AI may do" })`Permissions`,
  preset: msg({ context: "field label, a starting set of AI permissions" })`Preset`,
  presetStandard: msg({ context: "AI permissions preset, the default" })`Standard`,
  presetStandardDetail: msg("The defaults. It cannot ask for more."),
  presetDeveloper: msg({ context: "AI permissions preset, for development work" })`Developer`,
  presetDeveloperDetail: msg("The defaults, and it may ask you for anything else it can be given."),
  presetOwner: msg({
    context: "AI permissions preset, everything its owner may do",
  })`Everything (owner's)`,
  presetOwnerDetail: msg(
    "Everything you may do here that an AI can be given. You confirm each high-risk permission.",
  ),
  runMode: msg({ context: "field label, how a group AI's requests run" })`Run mode`,
  runModeThread: msg({
    context: "option, a group AI runs in its thread's mode",
  })`Same as its thread`,
  runModeThreadDetail: msg("Group requests run in the mode its thread has."),
  runModeFull: msg({ context: "option, a group AI runs in full access" })`Full access`,
  runModeFullDetail: msg(
    "Does what it is allowed below without asking you; a few risky actions still ask.",
  ),
  runModeAuto: msg({ context: "option, a group AI's run mode" })`Auto`,
  runModeAutoDetail: msg(
    "Work in its thread goes ahead; changes beyond it wait for your approval. Never more than its thread's own mode.",
  ),
  runModeEdits: msg({ context: "option, a group AI's run mode" })`Accept edits`,
  runModeEditsDetail: msg(
    "File edits go ahead; everything else waits for your approval. Never more than its thread's own mode.",
  ),
  runModeApproval: msg({ context: "option, a group AI's run mode" })`Approve all`,
  runModeApprovalDetail: msg("Everything but reading waits for your approval."),
  groupSide: msg({ context: "section title, what a group AI may do in the group" })`In the group`,
  machineWork: msg({
    context: "section title, what a group AI may do with threads and work on its computer",
  })`Threads and work on your computer`,
  machineOps: msg({
    context: "section title, what a group AI may do with settings and services on its computer",
  })`Settings and services on your computer`,
  machineReadonly: msg("Connect to this environment to change these."),
  ownerLacks: msg("You cannot do this in the group yourself."),
  always: msg("Every AI in a group has this."),
  groupCapOff: msg(
    "Turned off by the group's AI limits, so not in effect now. It comes back if the limit is lifted.",
  ),
  flagHigh: msg({ context: "badge, a high-risk permission" })`High risk`,
  flagSensitive: msg({ context: "badge, a permission that reads private data" })`Sensitive`,
  flagExposes: msg({ context: "badge, a permission that exposes work outside" })`Exposes`,
  flagIrreversible: msg({
    context: "badge, a permission whose actions cannot be undone",
  })`Permanent`,
  flagNative: msg({
    context: "badge, a permission whose use follows the run mode",
  })`Follows run mode`,
  mcpServers: msg({ context: "field label, MCP servers a group AI may use" })`MCP servers`,
  noMcpServers: msg("No other MCP servers on this environment."),
  confirmTitle: msg({ context: "dialog title" })`Grant a high-risk permission?`,
  confirmManyTitle: msg({ context: "dialog title" })`Confirm high-risk permissions`,
  confirmDetail: msg("Anyone who can wake this AI can use it."),
  confirmManyDetail: msg(
    "Turn on each one you want to grant. Anyone who can wake this AI can use them.",
  ),
  grant: msg({ context: "button, grant a permission to an AI" })`Grant`,
  savePermissions: msg({ context: "button" })`Save permissions`,
  saving: msg("Saving…"),
  loading: msg("Loading permissions…"),
  saveFailed: msg("Could not save permissions. Try again."),
  saveAddingToCeiling: msg({
    context: "button: save an AI's permissions and widen the computer's ceiling",
  })`Add to ceiling and save`,
  addAddingToCeiling: msg({
    context: "button: add an AI to a group and widen the computer's ceiling",
  })`Add to ceiling and add`,
  riskNoteThread: msg(
    "When someone in the group mentions it, it works on your computer in its thread's mode, within the permissions below.",
  ),
  riskNoteFull: msg(
    "When someone in the group mentions it, it does what the permissions below allow on your computer without asking you. Shell commands are not limited by per-tool permissions.",
  ),
  riskNoteAsk: msg(
    "When someone in the group mentions it, it works on your computer within the permissions below; what its run mode does not let it do waits for your approval.",
  ),
  legacyNotice: msg(
    "This AI had full access before permissions. It now has the Developer preset and runs group requests in full access, merging pull requests aside. Save its permissions to keep or change this.",
  ),
};

/** The run mode choices: `null` keeps its thread's mode. */
export const CHAT_BOT_RUN_MODES: ReadonlyArray<RuntimeMode | null> = [
  null,
  "full-access",
  "auto",
  "auto-accept-edits",
  "approval-required",
];

/** A choice's key, for pickers that want strings. */
export const chatBotRunModeKey = (mode: RuntimeMode | null): string => mode ?? "thread";
export const chatBotRunModeOfKey = (key: string): RuntimeMode | null =>
  CHAT_BOT_RUN_MODES.find((mode) => chatBotRunModeKey(mode) === key) ?? null;

export function chatBotRunModeText(
  mode: RuntimeMode | null,
  resolve: M = mSource,
): { readonly label: string; readonly detail: string } {
  const c = CHAT_BOT_GRANT_COPY;
  switch (mode) {
    case null:
      return { label: resolve(c.runModeThread), detail: resolve(c.runModeThreadDetail) };
    case "full-access":
      return { label: resolve(c.runModeFull), detail: resolve(c.runModeFullDetail) };
    case "auto":
      return { label: resolve(c.runModeAuto), detail: resolve(c.runModeAutoDetail) };
    case "auto-accept-edits":
      return { label: resolve(c.runModeEdits), detail: resolve(c.runModeEditsDetail) };
    case "approval-required":
      return { label: resolve(c.runModeApproval), detail: resolve(c.runModeApprovalDetail) };
  }
}

/** The add form's warning, as the chosen run mode makes it. */
export function chatBotRiskNoteText(mode: RuntimeMode | null, resolve: M = mSource): string {
  const c = CHAT_BOT_GRANT_COPY;
  return resolve(
    mode === null ? c.riskNoteThread : mode === "full-access" ? c.riskNoteFull : c.riskNoteAsk,
  );
}

// What saving permissions can fail with that says more than "try again".
const SAVE_FAILURE_REASONS: ReadonlySet<FwaiChatBotBindErrorReason> = new Set([
  "relay_unavailable",
  "no_tunnel",
  "not_member",
  "dissolved",
  "bot_not_found",
  "not_grantable",
  "unconfirmed_high_risk",
]);

/** Why saving a bot's permissions failed, from the environment's error. */
export function chatBotGrantSaveFailureText(failure: unknown, resolve: M = mSource): string {
  const reason = (failure as { readonly reason?: unknown } | null)?.reason;
  return typeof reason === "string" &&
    SAVE_FAILURE_REASONS.has(reason as FwaiChatBotBindErrorReason)
    ? chatBindFailureText(reason as FwaiChatBotBindErrorReason, resolve)
    : resolve(CHAT_BOT_GRANT_COPY.saveFailed);
}

export const CHAT_BOT_PRESETS: ReadonlyArray<ChatBotPreset> = ["standard", "developer", "owner"];

export function chatBotPresetText(
  preset: ChatBotPreset,
  resolve: M = mSource,
): { readonly label: string; readonly detail: string } {
  const c = CHAT_BOT_GRANT_COPY;
  switch (preset) {
    case "standard":
      return { label: resolve(c.presetStandard), detail: resolve(c.presetStandardDetail) };
    case "developer":
      return { label: resolve(c.presetDeveloper), detail: resolve(c.presetDeveloperDetail) };
    case "owner":
      return { label: resolve(c.presetOwner), detail: resolve(c.presetOwnerDetail) };
  }
}

export type ChatBotGrantFlag = "high" | "sensitive" | "exposes" | "irreversible" | "native";

export function chatBotGrantFlagText(flag: ChatBotGrantFlag, resolve: M = mSource): string {
  const c = CHAT_BOT_GRANT_COPY;
  switch (flag) {
    case "high":
      return resolve(c.flagHigh);
    case "sensitive":
      return resolve(c.flagSensitive);
    case "exposes":
      return resolve(c.flagExposes);
    case "irreversible":
      return resolve(c.flagIrreversible);
    case "native":
      return resolve(c.flagNative);
  }
}

export const chatBotPermissionDescription = (id: FwaiPermissionId, resolve: M = mSource): string =>
  resolve(FWAI_PERMISSION_DESCRIPTIONS[id]);

export const chatBotGrantFlagsOf = (id: FwaiPermissionId): ReadonlyArray<ChatBotGrantFlag> => {
  const spec = fwaiPermissionSpec(id);
  const flags: Array<ChatBotGrantFlag> = [];
  if (spec.high === true) flags.push("high");
  if (spec.sensitiveRead === true || spec.sensitiveAtScopeAll === true) flags.push("sensitive");
  if (spec.exposes === true) flags.push("exposes");
  if (spec.irreversible === true) flags.push("irreversible");
  if (spec.native === true) flags.push("native");
  return flags;
};

/** What the owner can give the bot here: never more than they may do in the group themselves. */
export function chatBotOwnerMayLend(
  access: ChatGroupAccess,
): (permission: ChatGroupPermission) => boolean {
  return (permission) =>
    access.role !== null &&
    fwaiPermissionSpec(permission).bot !== "never" &&
    (CHAT_BOT_OWNER_LENDS.has(permission) || chatGroupAllows(access, permission));
}

/** What the draft starts from and is checked against. */
export interface ChatBotGrantBase {
  /** As the relay keeps it; undefined for a bot not added yet. */
  readonly grant: ChatBotGrant | undefined;
  /** The bot's environment's machine ceiling; null while it cannot be read. */
  readonly ceiling: ChatBotMachineCeiling | null;
  /** The client is connected to the bot's environment with the access to change it. */
  readonly machineEditable: boolean;
  readonly ownerMay: (permission: ChatGroupPermission) => boolean;
  /** The group's cap on its AIs' group side (`chat.bots.cap`); null holds nothing back. */
  readonly groupCap: ChatBotGroupCap;
}

export interface ChatBotGrantDraft {
  readonly preset: ChatBotPreset;
  readonly chat: ReadonlyArray<ChatGroupPermission>;
  readonly fwai: ReadonlyArray<FwaiPermissionId>;
  readonly mcpServers: ReadonlyArray<string>;
  readonly runtimeMode: RuntimeMode | null;
  readonly mentionPolicy: ChatBotMentionPolicy;
  readonly selectedUserIds: ReadonlyArray<string>;
  /** ★ permissions the owner confirmed one by one in this draft. */
  readonly confirmed: ReadonlyArray<FwaiPermissionId>;
}

const sorted = <A extends string>(ids: Iterable<A>): ReadonlyArray<A> => [...new Set(ids)].sort();

/** The grant a bot holds as its owner reads it; an older relay sends none. */
export const chatBotGrantOf = (bot: Pick<ChatBot, "grant" | "policy">): ChatBotGrant =>
  bot.grant ?? chatBotGrantFromPolicy(bot.policy);

/** A new bot's base: the 普通 grant, editable once its environment's ceiling is read. */
export function chatBotNewGrantBase(
  access: ChatGroupAccess,
  groupCap: ChatBotGroupCap,
  ceiling: ChatBotMachineCeiling | null,
): ChatBotGrantBase {
  return {
    grant: undefined,
    ceiling,
    machineEditable: ceiling !== null,
    ownerMay: chatBotOwnerMayLend(access),
    groupCap,
  };
}

/** The draft as things stand: the grant as stored, past the ceiling or not. */
export function chatBotGrantDraft(
  base: ChatBotGrantBase,
  policy: Pick<ChatBotPolicy, "mentionPolicy" | "selectedUserIds"> = DEFAULT_CHAT_BOT_POLICY,
): ChatBotGrantDraft {
  const grant = base.grant ?? chatBotPresetGrant("standard");
  return {
    preset: grant.preset,
    chat: sorted(grant.chat.filter((id) => CHAT_BOT_GROUP_PERMISSIONS.includes(id))),
    fwai: sorted(grant.fwai),
    mcpServers: sorted(grant.mcpServers),
    runtimeMode: grant.runtimeMode,
    mentionPolicy: policy.mentionPolicy,
    selectedUserIds: policy.selectedUserIds,
    confirmed: [],
  };
}

/** The machine side can be changed from here: connected with the access, and the ceiling read. */
export const chatBotGrantMachineEditable = (base: ChatBotGrantBase): boolean =>
  base.machineEditable && base.ceiling !== null;
const machineEditable = chatBotGrantMachineEditable;

/**
 * Picks a preset: its permissions, the group side within what the owner may lend and the group's
 * cap allows, so a preset never fills (or asks to confirm) what the group holds back.
 */
export function chatBotGrantDraftWithPreset(
  draft: ChatBotGrantDraft,
  base: ChatBotGrantBase,
  preset: ChatBotPreset,
): ChatBotGrantDraft {
  const grant = chatBotPresetGrant(preset);
  const chat = sorted(
    grant.chat.filter((id) => base.ownerMay(id) && chatBotGroupCapAllows(base.groupCap, id)),
  );
  const fwai = machineEditable(base) ? grant.fwai : draft.fwai;
  const held = new Set<string>([...chat, ...fwai]);
  return {
    ...draft,
    preset,
    chat,
    ...(machineEditable(base) ? { fwai, mcpServers: [] } : {}),
    confirmed: draft.confirmed.filter((id) => held.has(id)),
  };
}

/** Turns one permission on or off; one the owner cannot change is left as it is. */
export function chatBotGrantDraftWith(
  draft: ChatBotGrantDraft,
  base: ChatBotGrantBase,
  id: FwaiPermissionId,
  on: boolean,
): ChatBotGrantDraft {
  if (chatBotGrantItemBlock(base, id) !== null) return draft;
  const toggle = <A extends string>(ids: ReadonlyArray<A>, value: A) =>
    sorted(on ? [...ids, value] : ids.filter((item) => item !== value));
  const confirmed = on ? draft.confirmed : draft.confirmed.filter((item) => item !== id);
  if ((CHAT_BOT_GROUP_PERMISSIONS as ReadonlyArray<string>).includes(id)) {
    return { ...draft, chat: toggle(draft.chat, id as ChatGroupPermission), confirmed };
  }
  const fwai = toggle(draft.fwai, id);
  return {
    ...draft,
    fwai,
    confirmed,
    // Servers go with the permission that uses them.
    ...(id === "fwai.mcp.external" && !on ? { mcpServers: [] } : {}),
  };
}

export function chatBotGrantDraftWithServer(
  draft: ChatBotGrantDraft,
  name: string,
  on: boolean,
): ChatBotGrantDraft {
  return {
    ...draft,
    mcpServers: sorted(
      on ? [...draft.mcpServers, name] : draft.mcpServers.filter((item) => item !== name),
    ),
  };
}

export function chatBotGrantDraftConfirmed(
  draft: ChatBotGrantDraft,
  ids: ReadonlyArray<FwaiPermissionId>,
): ChatBotGrantDraft {
  return { ...draft, confirmed: sorted([...draft.confirmed, ...ids]) };
}

/** What saving writes: the group grant, after what it adds to the ceiling. */
export interface ChatBotGrantWrite {
  readonly grant: ChatBotGrant;
  readonly policy: Pick<ChatBotPolicy, "mentionPolicy" | "selectedUserIds">;
  /** What the ceiling grows by, first; null when nothing new is granted past it. */
  readonly ceilingAdd: ChatBotMachineCeiling | null;
  readonly confirmHighRisk: ReadonlyArray<FwaiPermissionId>;
}

const grantOfDraft = (draft: ChatBotGrantDraft, base: ChatBotGrantBase): ChatBotGrant => {
  const stored = base.grant ?? chatBotPresetGrant("standard");
  const editable = machineEditable(base);
  return {
    preset: draft.preset,
    chat: sorted([...draft.chat, "chat.messages.read" as const]),
    fwai: editable ? draft.fwai : stored.fwai,
    mcpServers: !editable
      ? stored.mcpServers
      : draft.fwai.includes("fwai.mcp.external")
        ? draft.mcpServers
        : [],
    runtimeMode: draft.runtimeMode,
  };
};

/**
 * What the draft newly grants past the ceiling, which saving adds to it. What the stored grant held
 * past it already stays outside: the owner lowered the ceiling below it.
 */
const ceilingAddOf = (
  draft: ChatBotGrantDraft,
  base: ChatBotGrantBase,
): ChatBotMachineCeiling | null => {
  const ceiling = base.ceiling;
  if (!machineEditable(base) || ceiling === null) return null;
  const grant = grantOfDraft(draft, base);
  const had = base.grant;
  const add = normalizeChatBotMachineCeiling({
    fwai: grant.fwai.filter((id) => !ceiling.fwai.includes(id) && !had?.fwai.includes(id)),
    mcpServers: grant.mcpServers.filter(
      (name) => !ceiling.mcpServers.includes(name) && !had?.mcpServers.includes(name),
    ),
  });
  return add.fwai.length === 0 && add.mcpServers.length === 0 ? null : add;
};

/** What saving adds to the ceiling, in a line: each permission, then each MCP server. */
export function chatBotCeilingAddsText(add: ChatBotMachineCeiling, resolve: M = mSource): string {
  return [
    ...add.fwai.map((id) => chatBotPermissionDescription(id, resolve)),
    ...add.mcpServers,
  ].join("; ");
}

/** What saving the draft adds to the ceiling, for the owner to confirm: permissions and servers. */
export function chatBotGrantCeilingAdds(
  draft: ChatBotGrantDraft,
  base: ChatBotGrantBase,
): ChatBotMachineCeiling | null {
  return ceilingAddOf(draft, base);
}

/**
 * The full policy a write sends: the old switches the grant reads as, for a relay or environment
 * that knows no grants, over `policy` (the bot's own, or the default for a new one).
 */
export const chatBotPolicyOfWrite = (
  policy: Partial<ChatBotPolicy>,
  grant: ChatBotGrant,
): ChatBotPolicy => ({
  ...DEFAULT_CHAT_BOT_POLICY,
  ...policy,
  ...chatBotPolicyFieldsOf(grant),
});

/** After a save: nothing is waiting for a confirmation any more. */
export const chatBotGrantDraftSaved = (draft: ChatBotGrantDraft): ChatBotGrantDraft => ({
  ...draft,
  confirmed: [],
});

/**
 * The draft over a new base, the ceiling read or lost: the machine side as the base shows it, the
 * group side and the rest as the owner left them.
 */
export function chatBotGrantDraftRebased(
  draft: ChatBotGrantDraft,
  base: ChatBotGrantBase,
): ChatBotGrantDraft {
  const fresh = chatBotGrantDraft(base, draft);
  const group = new Set<string>(CHAT_BOT_GROUP_PERMISSIONS);
  return {
    ...draft,
    fwai: fresh.fwai,
    mcpServers: fresh.mcpServers,
    confirmed: draft.confirmed.filter((id) => group.has(id)),
  };
}

/** ★ permissions the draft adds, to the grant or the ceiling, that the owner has not confirmed. */
export function chatBotGrantUnconfirmed(
  draft: ChatBotGrantDraft,
  base: ChatBotGrantBase,
): ReadonlyArray<FwaiPermissionId> {
  const grant = grantOfDraft(draft, base);
  const add = ceilingAddOf(draft, base);
  return sorted([
    ...chatBotUnconfirmedHighRisk(base.grant, grant, draft.confirmed),
    ...(add === null || base.ceiling === null
      ? []
      : chatBotUnconfirmedHighRisk(
          { chat: [], ...base.ceiling },
          { chat: [], ...chatBotMachineCeilingWith(base.ceiling, add) },
          draft.confirmed,
        )),
  ]);
}

/** Drops what is still unconfirmed, for an owner who skipped some of a preset's ★ ones. */
export function chatBotGrantDraftWithoutUnconfirmed(
  draft: ChatBotGrantDraft,
  base: ChatBotGrantBase,
): ChatBotGrantDraft {
  const pending = new Set(chatBotGrantUnconfirmed(draft, base));
  if (pending.size === 0) return draft;
  const servers = pending.has("fwai.mcp.external");
  return {
    ...draft,
    chat: draft.chat.filter((id) => !pending.has(id)),
    fwai: draft.fwai.filter((id) => !pending.has(id)),
    mcpServers: servers
      ? draft.mcpServers.filter((name) => base.grant?.mcpServers.includes(name))
      : draft.mcpServers,
  };
}

export function chatBotGrantWriteOf(
  draft: ChatBotGrantDraft,
  base: ChatBotGrantBase,
): ChatBotGrantWrite {
  const grant = grantOfDraft(draft, base);
  const ceilingAdd = ceilingAddOf(draft, base);
  const held = new Set<FwaiPermissionId>([...grant.chat, ...grant.fwai]);
  return {
    grant,
    policy: { mentionPolicy: draft.mentionPolicy, selectedUserIds: draft.selectedUserIds },
    ceilingAdd,
    confirmHighRisk: draft.confirmed.filter((id) => held.has(id)),
  };
}

/** Whether saving would change anything. */
export function chatBotGrantDraftChanged(
  draft: ChatBotGrantDraft,
  initial: ChatBotGrantDraft,
): boolean {
  const same = (a: ReadonlyArray<string>, b: ReadonlyArray<string>) =>
    a.length === b.length && a.every((item, index) => item === b[index]);
  return !(
    draft.preset === initial.preset &&
    draft.runtimeMode === initial.runtimeMode &&
    draft.mentionPolicy === initial.mentionPolicy &&
    same(sorted(draft.selectedUserIds), sorted(initial.selectedUserIds)) &&
    same(draft.chat, initial.chat) &&
    same(draft.fwai, initial.fwai) &&
    same(draft.mcpServers, initial.mcpServers)
  );
}

/** Why a permission cannot be changed here; null when it can. */
export type ChatBotGrantItemBlock = "always" | "owner_lacks" | "machine_readonly";

function chatBotGrantItemBlock(
  base: ChatBotGrantBase,
  id: FwaiPermissionId,
): ChatBotGrantItemBlock | null {
  const spec = fwaiPermissionSpec(id);
  if (spec.bot === "always") return "always";
  if ((CHAT_BOT_GROUP_PERMISSIONS as ReadonlyArray<string>).includes(id)) {
    return base.ownerMay(id as ChatGroupPermission) ? null : "owner_lacks";
  }
  return machineEditable(base) ? null : "machine_readonly";
}

export function chatBotGrantBlockText(block: ChatBotGrantItemBlock, resolve: M = mSource): string {
  const c = CHAT_BOT_GRANT_COPY;
  switch (block) {
    case "always":
      return resolve(c.always);
    case "owner_lacks":
      return resolve(c.ownerLacks);
    case "machine_readonly":
      return resolve(c.machineReadonly);
  }
}

export type ChatBotGrantSectionId = "group" | "machineWork" | "machineOps";

export interface ChatBotGrantItem {
  readonly id: FwaiPermissionId;
  readonly flags: ReadonlyArray<ChatBotGrantFlag>;
  readonly checked: boolean;
  readonly block: ChatBotGrantItemBlock | null;
  /**
   * The group's cap turns it off: the owner may still change it, and the grant keeps it for when
   * the cap is lifted, but the bot does not hold it now.
   */
  readonly groupCapOff: boolean;
  /** Granted before, outside the environment's machine ceiling now: kept, not in effect. */
  readonly ceilingOff: boolean;
  /** Newly granted outside the ceiling: saving adds it there. */
  readonly ceilingAdds: boolean;
}

export interface ChatBotGrantSection {
  readonly id: ChatBotGrantSectionId;
  readonly items: ReadonlyArray<ChatBotGrantItem>;
  /** The machine side cannot be changed from here: connect to the environment first. */
  readonly readonly: boolean;
  /** How many of its permissions the bot holds now, the group's cap and the ceiling applied. */
  readonly inEffect: number;
}

// Where the catalog's settings and services part (§3a) starts.
const FIRST_OPS_PERMISSION: FwaiPermissionId = "fwai.settings.read";
const OPS_START = CHAT_BOT_MACHINE_PERMISSIONS.indexOf(FIRST_OPS_PERMISSION);

export function chatBotGrantSectionTitle(id: ChatBotGrantSectionId, resolve: M = mSource) {
  const c = CHAT_BOT_GRANT_COPY;
  return resolve(
    id === "group" ? c.groupSide : id === "machineWork" ? c.machineWork : c.machineOps,
  );
}

/** Every permission a bot may be given, in catalog order; ⛔ ones are not listed. */
export function chatBotGrantSections(
  draft: ChatBotGrantDraft,
  base: ChatBotGrantBase,
): ReadonlyArray<ChatBotGrantSection> {
  const chat = new Set<string>([...draft.chat, "chat.messages.read"]);
  const fwai = new Set<string>(draft.fwai);
  const group = new Set<string>(CHAT_BOT_GROUP_PERMISSIONS);
  const ceiling = base.ceiling;
  const outside = (id: FwaiPermissionId) =>
    !group.has(id) && ceiling !== null && !ceiling.fwai.includes(id);
  const hadBefore = new Set<string>(base.grant?.fwai ?? []);
  const item = (id: FwaiPermissionId, held: ReadonlySet<string>): ChatBotGrantItem => {
    const checked = held.has(id);
    const block = chatBotGrantItemBlock(base, id);
    // Only a granted item can be "not in effect"; one the owner may not lend says so already.
    const groupCapOff =
      checked &&
      block !== "owner_lacks" &&
      group.has(id) &&
      !chatBotGroupCapAllows(base.groupCap, id as ChatGroupPermission);
    const past = checked && outside(id);
    return {
      id,
      flags: chatBotGrantFlagsOf(id),
      checked,
      block,
      groupCapOff,
      ceilingOff: past && (hadBefore.has(id) || !machineEditable(base)),
      ceilingAdds: past && !hadBefore.has(id) && machineEditable(base),
    };
  };
  const section = (
    id: ChatBotGrantSectionId,
    items: ReadonlyArray<ChatBotGrantItem>,
    readonly: boolean,
  ): ChatBotGrantSection => ({
    id,
    items,
    readonly,
    inEffect: items.filter(
      (entry) =>
        entry.checked && !entry.groupCapOff && !entry.ceilingOff && entry.block !== "owner_lacks",
    ).length,
  });
  const readonly = !machineEditable(base);
  const machine = CHAT_BOT_MACHINE_PERMISSIONS.map((id) => item(id, fwai));
  return [
    // Every bot holds `chat.messages.read`: shown on and fixed.
    section(
      "group",
      CHAT_BOT_GROUP_PERMISSIONS.map((id) => item(id, chat)),
      false,
    ),
    section("machineWork", machine.slice(0, OPS_START), readonly),
    section("machineOps", machine.slice(OPS_START), readonly),
  ];
}

/** One of the owner's MCP servers under `fwai.mcp.external`, against the ceiling as items are. */
export interface ChatBotGrantServer {
  readonly name: string;
  readonly checked: boolean;
  /** Granted before, outside the ceiling now: kept, not in effect. */
  readonly ceilingOff: boolean;
  /** Newly granted outside the ceiling: saving adds it there. */
  readonly ceilingAdds: boolean;
}

export function chatBotGrantServers(
  draft: ChatBotGrantDraft,
  base: ChatBotGrantBase,
  names: ReadonlyArray<string>,
): ReadonlyArray<ChatBotGrantServer> {
  const ceiling = base.ceiling;
  const had = new Set(base.grant?.mcpServers ?? []);
  const editable = machineEditable(base);
  return names.map((name) => {
    const checked = draft.mcpServers.includes(name);
    const past = checked && ceiling !== null && !ceiling.mcpServers.includes(name);
    return {
      name,
      checked,
      ceilingOff: past && (had.has(name) || !editable),
      ceilingAdds: past && !had.has(name) && editable,
    };
  });
}

/** Each ★ permission the owner must confirm before `id` goes on, `id` itself or its server. */
export function chatBotGrantConfirmNeeded(
  draft: ChatBotGrantDraft,
  base: ChatBotGrantBase,
  next: ChatBotGrantDraft,
): ReadonlyArray<FwaiPermissionId> {
  const before = new Set(chatBotGrantUnconfirmed(draft, base));
  return chatBotGrantUnconfirmed(next, base).filter((id) => !before.has(id));
}

/** Copy about the ceiling of one environment, which it names. */
export const chatBotCeilingCopy = {
  /** On an AI's permission the stored grant holds outside its environment's ceiling. */
  outside: (environment: string, resolve: M = mSource) =>
    resolve(
      msg`Not within ${{ environment }}'s ceiling for group AIs, so not in effect now. It comes back if the ceiling is raised.`,
    ),
  /** On a permission newly granted outside it. */
  adds: (environment: string, resolve: M = mSource) =>
    resolve(
      msg`Outside ${{ environment }}'s ceiling for group AIs: saving adds it there, for every group AI on it.`,
    ),
  /** Above the button that adds an AI: what adding it puts in the ceiling of where it runs. */
  addsOnAdd: (environment: string, items: string, resolve: M = mSource) =>
    resolve(
      msg`Adding this AI also adds these to ${{ environment }}'s ceiling for group AIs, for every group AI on it: ${{ items }}`,
    ),
  groupAis: (count: number, resolve: M = mSource) =>
    resolve(
      msg`${plural(
        { count },
        { one: part`${{ count }} group AI`, other: part`${{ count }} group AIs` },
      )}`,
    ),
};

export const CHAT_BOT_CEILING_COPY = {
  title: msg({
    context: "settings section title: the most group AIs may do on each environment",
  })`Group AI ceilings`,
  detail: msg(
    "Each environment's ceiling is the most any group AI running there may do, whatever it is granted in a group. What an AI is granted outside it stays in its settings but is not in effect.",
  ),
  offline: msg({
    context: "an environment whose ceiling cannot be read or changed now",
  })`Offline, cannot change`,
  noEnvironments: msg("None of your environments can run group AIs here."),
  isDefault: msg("The default: everything a Developer AI may ask for."),
  reset: msg({ context: "button: put the ceiling back to its default" })`Reset to default`,
  save: msg({ context: "button: save the ceiling for group AIs" })`Save ceiling`,
  confirmHighRisk: msg({ context: "button, second confirmation" })`Confirm high-risk permissions`,
  loadFailed: msg("Could not read this environment's ceiling for group AIs."),
  saveFailed: msg("Could not save the ceiling. Try again."),
};

/** The ceiling as the owner edits it in settings, with the ★ permissions confirmed so far. */
export interface ChatBotCeilingDraft {
  readonly ceiling: ChatBotMachineCeiling;
  readonly confirmed: ReadonlyArray<FwaiPermissionId>;
}

export const chatBotCeilingDraft = (ceiling: ChatBotMachineCeiling): ChatBotCeilingDraft => ({
  ceiling: normalizeChatBotMachineCeiling(ceiling),
  confirmed: [],
});

export function chatBotCeilingDraftWith(
  draft: ChatBotCeilingDraft,
  id: FwaiPermissionId,
  on: boolean,
): ChatBotCeilingDraft {
  const fwai = on ? [...draft.ceiling.fwai, id] : draft.ceiling.fwai.filter((item) => item !== id);
  return {
    ceiling: normalizeChatBotMachineCeiling({
      fwai,
      // Servers go with the permission that uses them.
      mcpServers: id === "fwai.mcp.external" && !on ? [] : draft.ceiling.mcpServers,
    }),
    confirmed: on ? draft.confirmed : draft.confirmed.filter((item) => item !== id),
  };
}

export function chatBotCeilingDraftWithServer(
  draft: ChatBotCeilingDraft,
  name: string,
  on: boolean,
): ChatBotCeilingDraft {
  const servers = draft.ceiling.mcpServers;
  return {
    ...draft,
    ceiling: normalizeChatBotMachineCeiling({
      fwai: draft.ceiling.fwai,
      mcpServers: on ? [...servers, name] : servers.filter((item) => item !== name),
    }),
  };
}

export const chatBotCeilingDraftDefault = (draft: ChatBotCeilingDraft): ChatBotCeilingDraft => ({
  ...draft,
  ceiling: DEFAULT_CHAT_BOT_MACHINE_CEILING,
});

/** ★ permissions the draft adds over the stored ceiling that the owner has not confirmed. */
export const chatBotCeilingUnconfirmed = (
  stored: ChatBotMachineCeiling,
  draft: ChatBotCeilingDraft,
): ReadonlyArray<FwaiPermissionId> =>
  chatBotUnconfirmedHighRisk(
    { chat: [], ...stored },
    { chat: [], ...draft.ceiling },
    draft.confirmed,
  );

export const chatBotCeilingDraftChanged = (
  stored: ChatBotMachineCeiling,
  draft: ChatBotCeilingDraft,
): boolean => {
  const a = normalizeChatBotMachineCeiling(stored);
  const b = draft.ceiling;
  return (
    a.fwai.join("\0") !== b.fwai.join("\0") || a.mcpServers.join("\0") !== b.mcpServers.join("\0")
  );
};

export const chatBotCeilingDraftIsDefault = (draft: ChatBotCeilingDraft): boolean =>
  !chatBotCeilingDraftChanged(DEFAULT_CHAT_BOT_MACHINE_CEILING, draft);

/**
 * The ceiling editor's Reset and Save. A stored ceiling that equals the default still resets, so
 * it follows the default again (the environment drops a stored ceiling equal to it).
 */
export function chatBotCeilingEditorActions(
  stored: ChatBotMachineCeiling,
  draft: ChatBotCeilingDraft | null,
  isDefault: boolean,
): { readonly canReset: boolean; readonly canSave: boolean } {
  const current = draft ?? chatBotCeilingDraft(stored);
  const atDefault = chatBotCeilingDraftIsDefault(current);
  return {
    canReset: !atDefault || (!isDefault && draft === null),
    canSave:
      chatBotCeilingDraftChanged(stored, current) || (!isDefault && draft !== null && atDefault),
  };
}
