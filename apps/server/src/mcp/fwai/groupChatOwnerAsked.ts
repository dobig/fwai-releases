// fwai: a group request its bot's owner started, through none but their own AIs, never waits for
// them to vouch for the bot: they asked for it. And what an approval card says the call needs,
// when its permissions alone would not say it plainly.
import type { FwaiConfirmCardNeed } from "@t3tools/contracts";

import type * as ChatBotStore from "../../chatBot/ChatBotStore.ts";
import { given } from "./argumentValues.ts";
import type { ReachTarget } from "./groupChatGate.ts";

/**
 * Whether the request's whole chain is its bot's owner's: they started it (their message or
 * scheduled task) and every AI it passed through on the way is theirs. A chain through someone
 * else's AI carries that AI's instructions, so it is not the owner's own request.
 */
export const ownerStartedRequest = (
  row: Pick<ChatBotStore.StoredDelivery, "botId" | "envelope">,
  bots: ReadonlyArray<{ readonly id: string; readonly ownerUserId: string }>,
): boolean => {
  const owner = bots.find((bot) => bot.id === row.botId)?.ownerUserId;
  const { rootUser, trigger, chainUserIds } = row.envelope;
  if (owner === undefined || rootUser.userId !== owner) return false;
  if (trigger.kind === "agent" && trigger.ownerUserId !== owner) return false;
  // A relay older than `chainUserIds`: only a request no AI passed on is known to be theirs.
  if (chainUserIds === undefined) return trigger.kind !== "agent";
  // The relay starts every chain with its starter: an empty one is malformed, never the owner's.
  return chainUserIds.length > 0 && chainUserIds.every((userId) => userId === owner);
};

/** What approving the call lets it do, for the card; none when its permissions say it. */
export const approvalNeed = (
  name: string,
  args: Readonly<Record<string, unknown>>,
  reach: ReachTarget | undefined,
): FwaiConfirmCardNeed | undefined => {
  if (reach !== undefined) return { kind: "elsewhere", target: reach };
  if (name === "secret_list") return { kind: "vault-list" };
  if (name === "request_secret" && typeof args.name === "string") {
    return { kind: "vault-use", name: args.name };
  }
  if (name === "preview_act" && given(args.secretRef)) return { kind: "secret-input" };
  return undefined;
};
