// fwai: the permission editors as an IAM-style picker on web and mobile: what is granted, one
// row each, and a search that adds one more. A search matches a permission's id, its description
// (in English and the reader's language) and the tools that need it; what is granted already is
// listed as such, and what cannot be added with its reason. Rendering stays in the clients.
import {
  type ChatBotPreset,
  type ChatGroupPermission,
  chatBotGroupCapAllows,
  chatBotPresetGrant,
  FWAI_PERMISSION_IDS,
  FWAI_PERMISSION_TOOLS,
  type FwaiPermissionId,
  fwaiPermissionDomain,
  fwaiPermissionSpec,
} from "@t3tools/contracts";
import { FWAI_PERMISSION_DESCRIPTIONS } from "@t3tools/shared/fwaiPermissionsCopy";
import { mSource, msg, part, plural } from "gt-i18n";
import type { M } from "gt-i18n";

import {
  CHAT_BOT_GRANT_COPY,
  type ChatBotCeilingDraft,
  type ChatBotGrantBase,
  type ChatBotGrantDraft,
  type ChatBotGrantFlag,
  type ChatBotGrantItem,
  type ChatBotGrantSectionId,
  chatBotGrantFlagsOf,
  chatBotGrantMachineEditable,
  chatBotGrantSections,
} from "./fwaiChatBotGrantEditor.ts";

export const CHAT_BOT_PICKER_COPY = {
  addPermission: msg({
    context: "field label: search for a permission to give an AI",
  })`Add permission`,
  searchPlaceholder: msg("Search by permission, purpose or tool"),
  filterSection: msg({ context: "filter label: which group of permissions" })`Group`,
  anySection: msg({ context: "filter option: permissions of every group" })`All groups`,
  filterPreset: msg({
    context: "filter label: only permissions a preset includes",
  })`Filter by preset`,
  anyPreset: msg({ context: "filter option: not filtered by a preset" })`Any preset`,
  noResults: msg("No permission matches."),
  allGranted: msg("Every match is granted already."),
  granted: msg({ context: "label on a search result: the permission is held already" })`Granted`,
  showGranted: msg({
    context: "button on a search result that is held already: scroll to its row",
  })`Show in the list`,
  noneGranted: msg("No permissions granted."),
  grantedList: msg({ context: "list label: the permissions held now" })`Granted permissions`,
  never: msg("AIs are never given this."),
  groupCap: msg("The group's AI limits do not allow this."),
};

export const chatBotPickerRemoveLabel = (permission: string, resolve: M = mSource) =>
  resolve(msg({ context: "button: take a permission away" })`Remove ${{ permission }}`);

export const chatBotPickerShowMoreText = (count: number, resolve: M = mSource) =>
  resolve(msg({ context: "button: list more permissions" })`Show ${{ count }} more`);

export const chatBotPickerAddedText = (permission: string, resolve: M = mSource) =>
  resolve(msg({ context: "status after a permission was added" })`Added ${{ permission }}.`);

export const chatBotPickerPresetFilterText = (preset: string, resolve: M = mSource) =>
  resolve(
    msg({ context: "filter select's value: only what a preset includes" })`Filter: ${{ preset }}`,
  );

export const chatBotPickerCountText = (count: number, resolve: M = mSource) =>
  resolve(
    msg`${plural(
      { count },
      { one: part`${{ count }} permission`, other: part`${{ count }} permissions` },
    )}`,
  );

export const chatBotPickerInEffectText = (inEffect: number, count: number, resolve: M = mSource) =>
  resolve(msg`${{ inEffect }} of ${{ count }} in effect`);

/** How many search results show before "Show more"; the granted list is never cut. */
export const CHAT_BOT_PICKER_PAGE = 40;

export interface ChatBotPickerFilter {
  readonly query: string;
  readonly section: ChatBotGrantSectionId | null;
  readonly preset: ChatBotPreset | null;
}

export const CHAT_BOT_PICKER_NO_FILTER: ChatBotPickerFilter = {
  query: "",
  section: null,
  preset: null,
};

/** Results are listed once the owner searches or filters, not the whole catalog up front. */
export const chatBotPickerActive = (filter: ChatBotPickerFilter): boolean =>
  filter.query.trim() !== "" || filter.section !== null || filter.preset !== null;

/** Why a permission found by the search cannot be added here. */
export type ChatBotPickerUnavailable = "never" | "owner_lacks" | "group_cap" | "machine_readonly";

export function chatBotPickerUnavailableText(
  reason: ChatBotPickerUnavailable,
  resolve: M = mSource,
): string {
  switch (reason) {
    case "never":
      return resolve(CHAT_BOT_PICKER_COPY.never);
    case "owner_lacks":
      return resolve(CHAT_BOT_GRANT_COPY.ownerLacks);
    case "group_cap":
      return resolve(CHAT_BOT_PICKER_COPY.groupCap);
    case "machine_readonly":
      return resolve(CHAT_BOT_GRANT_COPY.machineReadonly);
  }
}

export interface ChatBotPickerResult {
  readonly id: FwaiPermissionId;
  /** null for the account and client side: AIs are never given it, and no group lists it. */
  readonly section: ChatBotGrantSectionId | null;
  readonly flags: ReadonlyArray<ChatBotGrantFlag>;
  /** Held already: listed greyed, its row in the granted list. */
  readonly granted: boolean;
  readonly unavailable: ChatBotPickerUnavailable | null;
  /** The tools the query matched, to show why it was found. */
  readonly tools: ReadonlyArray<string>;
}

const GROUP_IDS = FWAI_PERMISSION_IDS.filter((id) => fwaiPermissionDomain(id) === "chat");
const MACHINE_IDS = FWAI_PERMISSION_IDS.filter((id) => fwaiPermissionDomain(id) === "fwai");
/** The account and client side: found by a search, never given to an AI. */
const OTHER_IDS = FWAI_PERMISSION_IDS.filter(
  (id) => fwaiPermissionDomain(id) !== "chat" && fwaiPermissionDomain(id) !== "fwai",
);
// Where the catalog's settings and services part starts.
const FIRST_OPS_INDEX = MACHINE_IDS.indexOf("fwai.settings.read");
const SECTION_OF = new Map<FwaiPermissionId, ChatBotGrantSectionId>([
  ...GROUP_IDS.map((id) => [id, "group"] as const),
  ...MACHINE_IDS.map(
    (id, index) => [id, index < FIRST_OPS_INDEX ? "machineWork" : "machineOps"] as const,
  ),
]);

/** Which of the editor's groups a permission belongs to, ⛔ ones included; null for no group. */
export const chatBotPermissionSection = (id: FwaiPermissionId): ChatBotGrantSectionId | null =>
  SECTION_OF.get(id) ?? null;

/** The tools a query matched, or null when the permission does not match it. */
function matchOf(
  id: FwaiPermissionId,
  terms: ReadonlyArray<string>,
  resolve: M,
): ReadonlyArray<string> | null {
  if (terms.length === 0) return [];
  const tools = FWAI_PERMISSION_TOOLS[id] ?? [];
  const text = [
    id,
    mSource(FWAI_PERMISSION_DESCRIPTIONS[id]),
    resolve(FWAI_PERMISSION_DESCRIPTIONS[id]),
  ]
    .join("\n")
    .toLowerCase();
  const matched = new Set<string>();
  for (const term of terms) {
    const byTool = tools.filter((tool) => tool.includes(term));
    if (byTool.length === 0 && !text.includes(term)) return null;
    for (const tool of byTool) matched.add(tool);
  }
  return [...matched];
}

const termsOf = (query: string) =>
  query
    .toLowerCase()
    .split(/\s+/)
    .filter((term) => term !== "");

function search(
  candidates: ReadonlyArray<FwaiPermissionId>,
  filter: ChatBotPickerFilter,
  held: ReadonlySet<string>,
  unavailable: (id: FwaiPermissionId) => ChatBotPickerUnavailable | null,
  resolve: M,
): ReadonlyArray<ChatBotPickerResult> {
  const terms = termsOf(filter.query);
  const preset =
    filter.preset === null
      ? null
      : new Set<string>([
          ...chatBotPresetGrant(filter.preset).chat,
          ...chatBotPresetGrant(filter.preset).fwai,
        ]);
  const results: Array<ChatBotPickerResult> = [];
  for (const id of candidates) {
    const section = chatBotPermissionSection(id);
    if (filter.section !== null && filter.section !== section) continue;
    if (preset !== null && !preset.has(id)) continue;
    const tools = matchOf(id, terms, resolve);
    if (tools === null) continue;
    const granted = held.has(id);
    results.push({
      id,
      section,
      flags: chatBotGrantFlagsOf(id),
      granted,
      unavailable: granted ? null : unavailable(id),
      tools,
    });
  }
  // What can be added comes first, then what is granted, then what cannot be; each in catalog order.
  const addable = (result: ChatBotPickerResult) => !result.granted && result.unavailable === null;
  return [
    ...results.filter(addable),
    ...results.filter((result) => result.granted),
    ...results.filter((result) => result.unavailable !== null),
  ];
}

export interface ChatBotPickerGrantedItem extends ChatBotGrantItem {
  readonly section: ChatBotGrantSectionId;
}

/** Whether a granted permission is held now: the group's cap, the ceiling and the owner applied. */
export const chatBotGrantItemInEffect = (item: ChatBotGrantItem): boolean =>
  item.checked && !item.groupCapOff && !item.ceilingOff && item.block !== "owner_lacks";

/** What the draft grants, one row each in catalog order; `chat.messages.read` is always on and fixed. */
export function chatBotGrantPickerGranted(
  draft: ChatBotGrantDraft,
  base: ChatBotGrantBase,
): ReadonlyArray<ChatBotPickerGrantedItem> {
  return chatBotGrantSections(draft, base).flatMap((section) =>
    section.items.filter((item) => item.checked).map((item) => ({ ...item, section: section.id })),
  );
}

/** What the search finds for the grant: what it can add, what it holds, and what it cannot add. */
export function chatBotGrantPickerResults(
  draft: ChatBotGrantDraft,
  base: ChatBotGrantBase,
  filter: ChatBotPickerFilter,
  resolve: M = mSource,
): ReadonlyArray<ChatBotPickerResult> {
  const held = new Set<string>([...draft.chat, "chat.messages.read", ...draft.fwai]);
  const machineEditable = chatBotGrantMachineEditable(base);
  return search(
    [...GROUP_IDS, ...MACHINE_IDS, ...OTHER_IDS],
    filter,
    held,
    (id) => {
      const domain = fwaiPermissionDomain(id);
      if (fwaiPermissionSpec(id).bot === "never" || (domain !== "chat" && domain !== "fwai")) {
        return "never";
      }
      if (domain === "chat") {
        const permission = id as ChatGroupPermission;
        if (!base.ownerMay(permission)) return "owner_lacks";
        if (!chatBotGroupCapAllows(base.groupCap, permission)) return "group_cap";
        return null;
      }
      return machineEditable ? null : "machine_readonly";
    },
    resolve,
  );
}

export interface ChatBotCeilingPickerItem {
  readonly id: FwaiPermissionId;
  readonly section: ChatBotGrantSectionId | null;
  readonly flags: ReadonlyArray<ChatBotGrantFlag>;
}

/** What the ceiling holds, one row each in catalog order. */
export function chatBotCeilingPickerGranted(
  draft: ChatBotCeilingDraft,
): ReadonlyArray<ChatBotCeilingPickerItem> {
  const held = new Set<string>(draft.ceiling.fwai);
  return MACHINE_IDS.filter((id) => held.has(id)).map((id) => ({
    id,
    section: chatBotPermissionSection(id),
    flags: chatBotGrantFlagsOf(id),
  }));
}

/** What the search finds for the ceiling: the machine side, and the account side greyed. */
export function chatBotCeilingPickerResults(
  draft: ChatBotCeilingDraft,
  filter: ChatBotPickerFilter,
  resolve: M = mSource,
): ReadonlyArray<ChatBotPickerResult> {
  return search(
    [...MACHINE_IDS, ...OTHER_IDS],
    filter,
    new Set<string>(draft.ceiling.fwai),
    (id) =>
      fwaiPermissionSpec(id).bot === "never" || fwaiPermissionDomain(id) !== "fwai"
        ? "never"
        : null,
    resolve,
  );
}
