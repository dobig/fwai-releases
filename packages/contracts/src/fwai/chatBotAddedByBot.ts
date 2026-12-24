import { isRuntimeModeAbove, type RuntimeMode } from "../providerPolicy.ts";
import {
  type ChatBotGrant,
  chatBotUnconfirmedHighRisk,
  normalizeChatBotGrant,
} from "./chatBotGrants.ts";
import {
  CHAT_BOT_CONCURRENT_DELIVERIES_DEFAULT,
  type ChatBotPolicy,
  chatBotConcurrentDeliveries,
  DEFAULT_CHAT_BOT_POLICY,
} from "./chatBots.ts";
import type { ChatGroupPermission } from "./chatGroupPermissions.ts";
import type { FwaiPermissionId } from "./permissions.ts";

// fwai: a group AI holding `chat.bots.add` adds another thread of its owner's environment to its
// group (the permissions design §2, step 4c). The bot it adds holds at most what the adder holds
// now, in 普通, with no owner's MCP server and never `chat.bots.add` (no chains): the environment
// clamps the grant to that, and the relay refuses any grant past what it can see of the adder.

/** How many AIs one request may add to its group. */
export const CHAT_BOT_ADDS_PER_DELIVERY_MAX = 3;

/** Never part of a bot-added grant: no chains of adding, no owner's MCP servers. */
const NEVER_ADDED: ReadonlySet<FwaiPermissionId> = new Set<FwaiPermissionId>([
  "chat.bots.add",
  "fwai.mcp.external",
]);

/** What the adding bot holds now, which bounds the bot it adds. */
export interface ChatBotAddBound {
  readonly chat: ReadonlySet<ChatGroupPermission>;
  /** The machine side: the environment's is the adder's grant within its cap, the relay's its grant. */
  readonly fwai: ReadonlySet<FwaiPermissionId>;
  /**
   * The mode the adder's side chats run in. Null on the relay when the adder's grant keeps its
   * bound thread's mode, which only the environment knows.
   */
  readonly runtimeMode: RuntimeMode | null;
}

/**
 * Whether `grant` holds nothing the adder lacks, in 普通, with no MCP server and none of
 * `NEVER_ADDED`. Its mode must be set (a null one would follow the added thread's own mode) and
 * not above the adder's.
 */
export const chatBotGrantWithin = (
  grant: Pick<ChatBotGrant, "preset" | "chat" | "fwai" | "mcpServers" | "runtimeMode">,
  bound: ChatBotAddBound,
): boolean =>
  grant.preset === "standard" &&
  grant.mcpServers.length === 0 &&
  grant.chat.every(
    (id) => !NEVER_ADDED.has(id) && (id === "chat.messages.read" || bound.chat.has(id)),
  ) &&
  grant.fwai.every((id) => !NEVER_ADDED.has(id) && bound.fwai.has(id)) &&
  grant.runtimeMode !== null &&
  (bound.runtimeMode === null || !isRuntimeModeAbove(grant.runtimeMode, bound.runtimeMode));

/**
 * The grant the environment asks for: what was asked within what the adder holds, in 普通 (it
 * cannot ask its owner for more), no MCP server of the owner's, in `runtimeMode`.
 */
export const chatBotGrantClampedTo = (
  asked: ReadonlyArray<FwaiPermissionId>,
  bound: ChatBotAddBound & { readonly runtimeMode: RuntimeMode },
): ChatBotGrant => {
  const allowed = asked.filter((id) => !NEVER_ADDED.has(id));
  return normalizeChatBotGrant({
    preset: "standard",
    chat: allowed.filter((id): id is ChatGroupPermission =>
      bound.chat.has(id as ChatGroupPermission),
    ),
    fwai: allowed.filter((id) => bound.fwai.has(id)),
    mcpServers: [],
    runtimeMode: bound.runtimeMode,
  });
};

/**
 * The ★ permissions a bot-added grant carries beyond the default: the adder holds each of them,
 * which stands in for its owner's confirming them one by one.
 */
export const chatBotAddedHighRisk = (
  grant: Pick<ChatBotGrant, "chat" | "fwai" | "mcpServers">,
): ReadonlyArray<FwaiPermissionId> => chatBotUnconfirmedHighRisk(undefined, grant);

/**
 * A bot-added bot's policy: woken by whom the adder is, working on no more requests at once. The
 * rest follows its grant.
 */
export const chatBotAddedPolicy = (adder: ChatBotPolicy): ChatBotPolicy => ({
  ...DEFAULT_CHAT_BOT_POLICY,
  mentionPolicy: adder.mentionPolicy,
  selectedUserIds: adder.selectedUserIds,
  concurrentDeliveries: Math.min(
    CHAT_BOT_CONCURRENT_DELIVERIES_DEFAULT,
    chatBotConcurrentDeliveries(adder),
  ),
});
